import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { run } from './policy-discord.mjs';
import { policyDiff, message, summarize, threadParts, section } from './policy-summary.mjs';

const file = {
  filename: 'community.md',
  status: 'modified',
  patch: '@@ -15,2 +15,2 @@\n ## COM-02 정산\n-시작 1분 후\n+투표 마감부터 [미반영]',
};
const digest = {
  changes: ['COM-02 시작 1분 후 → 투표 마감부터 [미반영]'],
  cleanup: [],
  questions: [],
};
const aiResponse = (value = digest) =>
  Response.json({
    status: 'completed',
    usage: { input_tokens: 123, output_tokens: 52 },
    output: [
      { type: 'reasoning' },
      { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(value) }] },
    ],
  });

test('파일 경계, 이동, 삭제, 누락, 표 정렬 및 빈 칸 이동', () => {
  const diff = policyDiff([
    file,
    {
      filename: 'admin.md',
      status: 'modified',
      patch:
        '-| iOS   |  | 가능 |\n+| iOS | 가능 |  |\n \n-| 서식만    |   변경 |\n+| 서식만 | 변경 |',
    },
    { filename: 'board.md', status: 'removed', patch: '-게시판 삭제' },
    { filename: '새 정책.md', status: 'renamed', previous_filename: '예전 정책.md' },
    { filename: 'scripts/file name.txt', status: 'modified', patch: '+내부 코드' },
    {
      filename: 'private/note.md',
      status: 'renamed',
      previous_filename: 'memo.md',
      patch: '+내부 문서',
    },
    { filename: 'glossary.md', status: 'added' },
  ]);
  assert.match(diff.text, /COM-02 정산/);
  assert.match(diff.text, /iOS \| 가능/);
  assert.match(diff.text, /게시판 삭제/);
  assert.match(diff.text, /예전 정책.md → 새 정책.md/);
  assert.doesNotMatch(diff.text, /서식만|내부/);
  assert.equal(diff.partial, true);
  assert.equal(policyDiff([file], 2).partial, true);
  assert.deepEqual(policyDiff([{ filename: '.github/test.md' }]).areas, []);
});

test('작성자 양식은 정확한 섹션만 읽고 주석과 빈 목록을 제외한다', () => {
  assert.deepEqual(
    section(
      '## 변경 내용 추가\r\n무시\r\n## 변경 내용\r\n<!-- 안내 -->\r\n-\r\n* 하나\r\n- 둘\r\n## 근거\r\n셋',
      '변경 내용',
      1,
    ),
    ['하나'],
  );
});

test('긴 메시지에는 링크, 확인 안내, 생략 표시를 남긴다. 스레드에는 중간 줄도 보존한다', () => {
  const pr = {
    title: '@everyone ' + '😃'.repeat(200),
    body: '## 근거\n' + '가'.repeat(500),
    html_url: 'https://example.com/policy',
  };
  const diff = { areas: ['<@&777>'], text: '``` @here' + '😃'.repeat(12000) };
  const text = message(
    pr,
    'review',
    diff,
    {
      changes: Array(5).fill('<@555>'.repeat(100)),
      cleanup: ['A'.repeat(500)],
      questions: ['B'.repeat(800)],
    },
    { role: '777', hours: 48 },
  );
  assert.ok(text.length < 1950 && text.isWellFormed());
  assert.match(text, /✅/);
  assert.match(text, /일부 변경/);
  assert.ok(text.includes(pr.html_url + '/files'));
  assert.doesNotMatch(text, /@everyone|<@555>/);
  assert.equal(text.split('<@&777>').length, 2);
  const parts = threadParts(diff, pr.html_url);
  assert.equal(parts.length, 9);
  assert.ok(
    parts.every((part) => part.isWellFormed() && part.length < 1900 && !part.includes('@here')),
  );
  assert.match(parts.at(-1), /policy\/files/);
  assert.match(threadParts({ text: 'A'.repeat(2000) + '마지막 줄' }, pr.html_url)[1], /마지막 줄/);
});

test('Responses API는 공개 변경 줄만 전달하고 일시적인 서버 오류에 한 번 재시도한다', async () => {
  const calls = [];
  const result = await summarize(
    { text: '가'.repeat(25000) },
    { OPENAI_API_KEY: 'sample' },
    async (url, options) => {
      calls.push({ url, ...JSON.parse(options.body) });
      return calls.length === 1 ? new Response('', { status: 503 }) : aiResponse();
    },
    () => {},
  );
  assert.deepEqual(result, digest);
  assert.equal(calls.length, 2);
  const request = calls[0];
  assert.equal(request.url, 'https://api.openai.com/v1/responses');
  assert.equal(request.input.length, 20000);
  assert.equal(request.model, 'gpt-6-luna');
  assert.equal(request.store, false);
  assert.equal(request.reasoning.effort, 'none');
  assert.equal(request.max_output_tokens, 1200);
  assert.equal(request.text.format.strict, true);
});

test('키 미등록, 요약 끄기, 빈 변경, 인증 실패, 한도 초과, 불완전 응답, 타임아웃은 안전하게 대체한다', async () => {
  const logs = [];
  const log = (line) => logs.push(line);
  const env = { OPENAI_API_KEY: 'sensitive' };
  let calls = 0;
  for (const [config, text] of [
    [{}, 'abc'],
    [{ ...env, SUMMARY: 'off' }, 'abc'],
    [env, ''],
  ]) {
    assert.equal(await summarize({ text }, config, () => calls++, log), null);
  }
  assert.equal(calls, 0);
  for (const fetchApi of [
    () => new Response('sensitive', { status: 401 }),
    () => new Response('sensitive', { status: 429 }),
    () => Response.json({ status: 'incomplete' }),
    () => aiResponse({ changes: [1] }),
    () => aiResponse({ changes: [], cleanup: [], questions: [] }),
    () => {
      throw new Error('sensitive');
    },
  ])
    assert.equal(await summarize({ text: 'abc' }, env, fetchApi, log), null);
  assert.doesNotMatch(logs.join(''), /sensitive/);
});

// GitHub 댓글과 Discord 채널만 메모리에 유지해 중단 후 별도 실행도 검증합니다.
function fixture() {
  const env = {
    GITHUB_REPOSITORY: 'sample/policy',
    GITHUB_EVENT_NAME: 'pull_request_target',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_TOKEN: 'gh-secret',
    POLICY_DISCORD_ENABLED: 'true',
    DISCORD_CHANNEL_ID: '111',
    DISCORD_ROLE_ID: '222',
    DISCORD_MEMBER_IDS: '333,444,444',
    DISCORD_PM_IDS: '555',
    DISCORD_BOT_TOKEN: 'discord-secret',
    OPENAI_API_KEY: 'openai-secret',
  };
  const pr = {
    number: 9,
    html_url: 'https://example.com/policy',
    title: '정산 @everyone <@555>',
    labels: [],
    state: 'open',
    head: { repo: { full_name: env.GITHUB_REPOSITORY }, sha: 'first' },
    base: { ref: 'main' },
    body: '## 변경 내용\n- 수동 요약\n## 근거\n- 비전송 근거',
  };
  const f = {
    env,
    pr,
    files: [file],
    calls: [],
    comments: [],
    messages: [],
    reactions: [],
    time: Date.parse('2026-12-01T00:00:00Z'),
    logs: [],
  };
  async function fetchApi(url, options) {
    const { hostname, pathname, searchParams } = new URL(url);
    const path = pathname.replace(/^\/repos\/sample\/policy|^\/api\/v10/, '');
    const method = options.method;
    const body = options.body && JSON.parse(options.body);
    const call = { hostname, path, method, body, auth: options.headers.Authorization };
    f.calls.push(call);
    const failure = f.intercept?.(call);
    if (failure) return failure;
    const start = (Number(searchParams.get('page')) - 1) * 100;
    if (hostname === 'api.openai.com') return aiResponse();
    if (hostname === 'api.github.com') {
      if (path === '/pulls/9') return Response.json(pr);
      if (path === '/pulls/9/files') return Response.json(f.files.slice(start, start + 100));
      if (path === '/issues/9/comments' && method === 'GET')
        return Response.json(f.comments.slice(start, start + 100));
      if (path === '/issues/9/comments' && method === 'POST') {
        const comment = {
          id: 88,
          user: { id: 41898282, login: 'github-actions[bot]' },
          body: body.body,
        };
        f.comments.push(comment);
        return Response.json(comment);
      }
      if (path === '/issues/comments/88' && method === 'PATCH') {
        f.comments.find((c) => c.id === 88).body = body.body;
        return Response.json({});
      }
    }
    if (hostname === 'discord.com') {
      if (path === '/users/@me') return Response.json({ id: 'bot' });
      if (path === '/channels/111') return Response.json({ guild_id: '666' });
      if (path.includes('/reactions/')) {
        if (method === 'PUT') return new Response(null, { status: 204 });
        return Response.json(
          searchParams.has('after') ? f.reactions.slice(100) : f.reactions.slice(0, 100),
        );
      }
      if (path.endsWith('/messages')) {
        if (method === 'GET') return Response.json(f.messages.filter((m) => m.path === path));
        const sent = {
          id: String(1000 + f.messages.length),
          author: { id: 'bot' },
          timestamp: new Date(f.time).toISOString(),
          path,
          ...body,
        };
        f.messages.push(sent);
        return Response.json(sent);
      }
      const original = f.messages.find((m) => m.id === path.split('/')[4]);
      if (path.endsWith('/threads')) {
        original.thread = { id: original.id };
        return Response.json(original.thread);
      }
      if (original) return Response.json(original);
    }
    return new Response('', { status: 400 });
  }
  const deps = {
    fetchApi,
    now: () => f.time,
    log: (line) => f.logs.push(line),
    sleep: async () => {},
  };
  f.fire = (action = 'opened') => run(env, { action, pull_request: pr }, deps);
  f.check = () => run({ ...env, GITHUB_EVENT_NAME: 'schedule', POLICY_PR_NUMBER: '9' }, {}, deps);
  f.manual = (mode) =>
    run(
      { ...env, GITHUB_EVENT_NAME: 'workflow_dispatch', POLICY_PR_NUMBER: '9' },
      { inputs: { mode } },
      deps,
    );
  f.posts = () => f.messages.filter((m) => m.path === '/channels/111/messages');
  f.ai = () => f.calls.filter((c) => c.hostname === 'api.openai.com');
  return f;
}

test('최초 검토, 추가 커밋, 재오픈, PM 멘션, 최종 확정 및 재실행', async () => {
  const f = fixture();
  await f.fire();
  assert.equal(f.messages.length, 2);
  assert.deepEqual(f.posts()[0].allowed_mentions, {
    parse: [],
    users: [],
    roles: ['222'],
    replied_user: false,
  });
  assert.match(f.posts()[0].content, /AI 요약/);
  assert.doesNotMatch(f.posts()[0].content, /@everyone|<@555>/);
  assert.ok(
    f.messages.every((m) => m.enforce_nonce && m.nonce.length <= 25 && m.content.length <= 2000),
  );
  assert.ok(f.calls.some((c) => c.method === 'PUT' && c.path.endsWith('/@me')));
  assert.match(f.comments[0].body, /discord.com\/channels\/666\/111\/1000/);
  assert.doesNotMatch(f.comments[0].body, /333|444|555|secret/);
  assert.doesNotMatch(JSON.stringify(f.ai()[0].body), /비전송 근거|@everyone|<@555>/);
  f.pr.head.sha = 'second';
  f.files = [{ ...file, patch: '+최종 정책' }];
  await f.fire('synchronize');
  await f.fire('reopened');
  f.pr.labels = [{ name: 'PM 결정 필요' }];
  await f.fire('labeled');
  await f.fire('labeled');
  assert.equal(f.posts().length, 2);
  assert.deepEqual(f.posts()[1].allowed_mentions.users, ['555']);
  assert.equal(f.ai().length, 1);
  f.pr.state = 'closed';
  f.pr.merged = true;
  await f.fire('closed');
  await f.fire('closed');
  assert.equal(f.ai().length, 2);
  assert.match(f.ai()[1].body.input, /최종 정책/);
  assert.equal(f.posts().length, 3);
  assert.match(f.posts()[2].content, /정책 변경 확정/);
  assert.deepEqual(f.posts()[2].allowed_mentions.roles, []);
  assert.equal(f.comments.length, 1);
  assert.ok(
    f.calls.every(
      (c) =>
        c.auth ===
        {
          'api.github.com': 'Bearer gh-secret',
          'discord.com': 'Bot discord-secret',
          'api.openai.com': 'Bearer openai-secret',
        }[c.hostname],
    ),
  );
});

test('포크, 운영 비활성화, 잘못된 브랜치, 단순 종료는 API를 호출하지 않는다', async () => {
  const f = fixture();
  f.env.POLICY_DISCORD_ENABLED = '';
  await f.fire();
  f.env.POLICY_DISCORD_ENABLED = 'true';
  f.env.GITHUB_REF = 'refs/heads/feature';
  await f.fire();
  f.env.GITHUB_REF = 'refs/heads/main';
  await f.fire('closed');
  f.pr.head.repo.full_name = 'fork/policy';
  await f.fire();
  assert.equal(f.calls.length, 0);
});

test('Draft, 문서 정리, 정책 외 변경은 제외하고 최초 대상이 된 시점에 발송한다', async () => {
  const f = fixture();
  f.pr.draft = true;
  await f.fire();
  f.pr.draft = false;
  f.pr.labels = [{ name: '문서 정리' }];
  await f.fire('ready_for_review');
  f.pr.labels = [];
  f.files = Array(100).fill({ filename: '.github/not-policy.md', patch: '+secret' });
  await f.fire('unlabeled');
  assert.equal(f.posts().length, 0);
  f.files.push(file);
  await f.fire('synchronize');
  assert.equal(f.posts().length, 1);
  assert.doesNotMatch(f.ai()[0].body.input, /secret/);
  f.pr.labels = [{ name: '문서 정리' }];
  f.time += 50 * 3600000;
  await f.check();
  f.pr.merged = true;
  f.pr.state = 'closed';
  await f.fire('closed');
  assert.equal(f.posts().length, 1);
});

test('봇을 사칭한 댓글을 무시하고 두 번째 페이지의 실제 상태만 신뢰한다', async () => {
  const f = fixture();
  f.comments = Array(100).fill({
    id: 2,
    user: { login: 'github-actions[bot]', id: 1 },
    body: '<!-- policy-discord:v1 {"channel":"111","review":{"id":"4","done":true}} -->',
  });
  await f.fire();
  await f.fire();
  assert.equal(f.posts().length, 1);
  assert.equal(f.comments.length, 101);
});

test('48시간 경계에서 여러 페이지의 반응을 확인하고 미확인자만 한 번 멘션한다', async () => {
  const f = fixture();
  await f.check();
  assert.equal(f.posts().length, 0);
  await f.fire('ready_for_review');
  f.time += 48 * 3600000 - 1;
  await f.check();
  assert.equal(f.posts().length, 1);
  f.reactions = [
    ...Array.from({ length: 100 }, (_, i) => ({ id: String(800 + i) })),
    { id: '333' },
  ];
  f.time++;
  await f.check();
  await f.check();
  assert.equal(f.posts().length, 2);
  assert.deepEqual(f.posts()[1].allowed_mentions.users, ['444']);
  assert.equal(f.posts()[1].message_reference.message_id, '1000');
  assert.equal(f.ai().length, 1);
  assert.doesNotMatch(f.comments[0].body, /333|444/);
});

test('전원 확인과 삭제된 원본에는 리마인드를 발송하지 않는다', async () => {
  for (const deleted of [false, true]) {
    const f = fixture();
    await f.fire();
    f.time += 50 * 3600000;
    f.reactions = [{ id: '333' }, { id: '444' }];
    if (deleted)
      f.intercept = ({ path }) =>
        path.includes('/reactions/') && new Response('secret', { status: 404 });
    await f.check();
    assert.equal(f.posts().length, 1);
    assert.doesNotMatch(f.logs.join(''), /secret/);
  }
});

test('전송 직후 GitHub 저장에 실패해도 다음 실행이 발송된 메시지를 찾아 복구한다', async () => {
  const f = fixture();
  f.intercept = ({ method }) => method === 'PATCH' && new Response('secret', { status: 503 });
  await assert.rejects(f.fire(), /GitHub.*503/);
  assert.equal(f.posts().length, 1);
  f.time += 60 * 60000;
  f.intercept = null;
  await f.fire();
  assert.equal(f.posts().length, 1);
  assert.equal(f.ai().length, 1);
  assert.equal(f.messages.length, 2);
  assert.match(f.comments[0].body, /검토 요청/);
});

test('스레드 중단 후 재개, Discord 429 재시도, AI 장애 시 수동 요약', async () => {
  const f = fixture();
  let limited = true;
  f.intercept = ({ hostname, path }) => {
    if (hostname === 'api.openai.com') return new Response('secret', { status: 429 });
    if (limited && path === '/channels/111') {
      limited = false;
      return new Response('', { status: 429, headers: { 'retry-after': '0.1' } });
    }
    if (path.endsWith('/threads')) return new Response('secret', { status: 403 });
  };
  await assert.rejects(f.fire(), /Discord.*403/);
  f.intercept = null;
  await f.fire();
  assert.equal(f.posts().length, 1);
  assert.match(f.posts()[0].content, /수동 요약/);
  assert.equal(f.messages.length, 2);
  assert.doesNotMatch(f.logs.join(''), /secret/);
});

test('DRY_RUN은 인증 정보나 이벤트 파일이 없어도 동작한다', () => {
  const output = execFileSync(process.execPath, ['.github/scripts/policy-discord.mjs'], {
    env: { DRY_RUN: '1' },
    encoding: 'utf8',
  });
  assert.match(output, /정책 변경 검토 요청/);
  assert.match(output, /정책 변경 확정/);
});

test('표 너비 변경과 새 섹션이 같은 블록에 있어도 실제 정책 변경만 추출한다', () => {
  const diff = policyDiff([
    {
      filename: 'community.md',
      status: 'modified',
      patch: [
        ' ## COM-02 정산',
        '-| 항목 | 서버 |',
        '-| ---- | ---- |',
        '-| 시점 | 시작 1분 후 |',
        '-| 유지 | 맞음 |',
        '+| 항목 | 서버          |',
        '+| ---- | ------------- |',
        '+| 시점 | 투표 마감부터  |',
        '+| 유지 | 맞음          |',
        '+',
        '+## 확인이 필요한 항목',
        '+마감 직후 화면은 미정입니다.',
      ].join('\n'),
    },
  ]);
  assert.match(diff.text, /COM-02/);
  assert.match(diff.text, /시작 1분 후/);
  assert.match(diff.text, /투표 마감부터/);
  assert.match(diff.text, /미정입니다/);
  assert.doesNotMatch(diff.text, /유지|서버|----/);
});

test('수동 리마인드는 지정된 번호와 명시적인 remind 모드에서만 처리한다', async () => {
  const f = fixture();
  f.env.SUMMARY = 'off';
  f.env.REMIND_AFTER_HOURS = '0.05';
  await f.fire();
  f.time += 180000;
  await f.manual('preview');
  assert.equal(f.posts().length, 1);
  await f.manual('remind');
  assert.equal(f.posts().length, 2);
  assert.equal(f.ai().length, 0);
});

test('리마인드 발송 후 댓글 저장 재시도에서는 이미 전송한 답장을 재사용한다', async () => {
  const f = fixture();
  await f.fire();
  f.time += 49 * 3600000;
  f.intercept = ({ method }) =>
    method === 'PATCH' && f.posts().length === 2 && new Response('', { status: 503 });
  await assert.rejects(f.check(), /GitHub.*503/);
  f.intercept = null;
  await f.check();
  await f.check();
  assert.equal(f.posts().length, 2);
});

test('요청 후 본문이 바뀌어도 복구 시 다른 버전의 변경 내역을 붙이지 않는다', async () => {
  const f = fixture();
  f.intercept = ({ method }) => method === 'PATCH' && new Response('', { status: 503 });
  await assert.rejects(f.fire(), /GitHub.*503/);
  f.intercept = null;
  f.pr.head.sha = 'new';
  f.files = [{ ...file, patch: '+복구 중 추가된 줄' }];
  await f.fire('synchronize');
  assert.equal(f.posts().length, 1);
  assert.match(f.messages.at(-1).content, /최신 변경 내역/);
  assert.doesNotMatch(f.messages.at(-1).content, /복구 중 추가된 줄/);
});
