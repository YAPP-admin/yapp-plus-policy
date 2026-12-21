import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { message, policyDiff, summarize, threadParts, safe, clip } from './policy-summary.mjs';

const ACK = encodeURIComponent('✅');
const MARKER = /<!-- policy-discord:v1 (.+) -->$/;
const hasLabel = (pr, name) => pr.labels.some((label) => label.name === name);
const mentions = (ids) => ids.map((id) => `<@${id}>`).join(' ');

class SetupError extends Error {}

function config(env) {
  const ids = (key) => {
    const list = [...new Set((env[key] || '').split(/[\s,]+/).filter(Boolean))];
    if (!list.length || list.length > 75 || list.some((id) => !/^\d{1,20}$/.test(id))) {
      throw new SetupError(`${key} 설정을 확인하세요 (1~75개).`);
    }
    return list;
  };
  const hours = Number(env.REMIND_AFTER_HOURS || 48);
  if (!Number.isFinite(hours) || hours <= 0)
    throw new SetupError('REMIND_AFTER_HOURS 설정을 확인하세요.');
  if (!env.GITHUB_TOKEN || !env.DISCORD_BOT_TOKEN || !env.GITHUB_REPOSITORY)
    throw new SetupError('토큰과 저장소 설정을 확인하세요.');
  const role = ids('DISCORD_ROLE_ID'),
    channel = ids('DISCORD_CHANNEL_ID');
  if (role.length !== 1 || channel.length !== 1)
    throw new SetupError('채널과 역할은 하나씩 지정하세요.');
  return {
    repo: env.GITHUB_REPOSITORY,
    channel: channel[0],
    role: role[0],
    members: ids('DISCORD_MEMBER_IDS'),
    pm: ids('DISCORD_PM_IDS'),
    hours,
  };
}

// 경로, 요청 본문, 응답 원문에는 개인 ID가 포함될 수 있으므로 에러에 노출하지 않습니다.
class ApiError extends Error {
  constructor(service, status) {
    super(`${service} 요청 실패 (${status})`);
    this.service = service;
    this.status = status;
  }
}

function api(service, base, token, fetchApi, sleep) {
  return async (path, method = 'GET', body) => {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetchApi(base + path, {
          method,
          signal: AbortSignal.timeout(15000),
          redirect: 'error',
          headers: {
            Authorization: token,
            'Content-Type': 'application/json',
            'User-Agent': 'YAPP-Policy-Discord/1.0',
          },
          body: body && JSON.stringify(body),
        });
        if (res.ok) return res.status === 204 ? null : await res.json();
      } catch {
        res = null;
      }
      const status = res?.status ?? 0;
      // 성공 여부가 모호한 POST는 중복 생성하지 않습니다. 다음 실행에서 상태를 대조합니다.
      const retry = status === 429 || (method !== 'POST' && (!status || status >= 500));
      const seconds = Number(res?.headers?.get('retry-after') || 2 ** attempt);
      if (!retry || attempt >= 2 || !Number.isFinite(seconds) || seconds > 30)
        throw new ApiError(service, status);
      await sleep(seconds * 1000);
    }
  };
}

async function* pages(gh, path) {
  for (let i = 1; ; i++) {
    const page = await gh(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${i}`);
    yield* page;
    if (page.length < 100) return;
  }
}

async function stateComment(gh, number, channel) {
  const path = `/issues/${number}/comments`;
  let id;
  let state = { channel };
  for await (const comment of pages(gh, path)) {
    if (comment.user?.id !== 41898282 || comment.user.login !== 'github-actions[bot]') continue;
    const match = comment.body?.match(MARKER);
    if (!match) continue;
    const saved = JSON.parse(match[1]);
    if (saved.channel !== channel) continue;
    id = comment.id;
    state = saved;
    break;
  }
  async function save() {
    const links = [];
    for (const [kind, title] of [
      ['review', '검토 요청'],
      ['merged', '변경 확정'],
    ]) {
      const record = state[kind];
      if (record?.id)
        links.push(
          `[디스코드 ${title}](https://discord.com/channels/${state.guild}/${channel}/${record.id})`,
        );
    }
    const body = [
      links.join(' · ') || '디스코드 알림을 준비하고 있습니다.',
      '',
      `<!-- policy-discord:v1 ${JSON.stringify(state)} -->`,
    ].join('\n');
    if (id) await gh(`/issues/comments/${id}`, 'PATCH', { body });
    else id = (await gh(path, 'POST', { body })).id;
  }
  return { state, save };
}

async function missingMembers(discord, path, members) {
  const missing = new Set(members);
  let after = '';
  do {
    const users = await discord(`${path}/reactions/${ACK}?limit=100${after}`);
    for (const user of users) if (!user.bot) missing.delete(user.id);
    if (users.length < 100) break;
    after = `&after=${users.at(-1).id}`;
  } while (missing.size);
  return [...missing];
}

// Discord의 nonce 중복 방지는 몇 분만 유효합니다. 저장 중 중단된 요청은 봇의 실제 메시지도 조회합니다.
async function recover(discord, channel, suffix, since) {
  const bot = await discord('/users/@me');
  let before = '';
  for (;;) {
    const page = await discord(`/channels/${channel}/messages?limit=100${before}`);
    const sent = page.find((m) => m.author.id === bot.id && m.content.endsWith(suffix));
    if (sent) return sent;
    if (page.length < 100 || Date.parse(page.at(-1).timestamp) < since - 60000) return null;
    before = `&before=${page.at(-1).id}`;
  }
}

const labels = { review: '검토 요청', merged: '변경 확정', pm: 'PM 확인', remind: '읽음 확인' };

function delivery({ state, save }, discord, cfg, number, now) {
  return async (key, build, channel = cfg.channel) => {
    const nonce = createHash('sha256')
      .update(`${cfg.repo}/${channel}/${number}/${key}`)
      .digest('hex')
      .slice(0, 24);
    const [kind, part] = key.split('-');
    const suffix = `\n-# ${cfg.repo} #${number} · ${labels[kind]}${part ? ' · 변경 내역 ' + part : ''}`;
    state.pending ??= {};
    let sent;
    if (state.pending[key]) sent = await recover(discord, channel, suffix, state.pending[key]);
    else {
      state.pending[key] = now();
      await save();
    }
    if (!sent) {
      const { content, users = [], roles = [], reply } = await build();
      const body = {
        content: content + suffix,
        nonce,
        enforce_nonce: true,
        allowed_mentions: { parse: [], users, roles, replied_user: false },
      };
      if (reply) body.message_reference = { message_id: reply, fail_if_not_exists: true };
      sent = await discord(`/channels/${channel}/messages`, 'POST', body);
    }
    delete state.pending[key];
    // 호출자가 다음 단계의 완료 상태와 함께 저장합니다.
    return sent;
  };
}

export async function run(
  env,
  event,
  { fetchApi, now = Date.now, log = console.log, sleep = delay },
) {
  if (env.POLICY_DISCORD_ENABLED !== 'true' || env.GITHUB_REF !== 'refs/heads/main') return;
  const isPR = env.GITHUB_EVENT_NAME === 'pull_request_target';
  if (
    !isPR &&
    env.GITHUB_EVENT_NAME !== 'schedule' &&
    !(env.GITHUB_EVENT_NAME === 'workflow_dispatch' && event.inputs?.mode === 'remind')
  )
    return;
  const eligible = (pr) =>
    pr?.base.ref === 'main' &&
    pr.head.repo?.full_name === env.GITHUB_REPOSITORY &&
    !pr.draft &&
    !hasLabel(pr, '문서 정리');
  if (
    isPR &&
    (!eligible(event.pull_request) || (event.action === 'closed' && !event.pull_request.merged))
  )
    return;

  const cfg = config(env);
  const gh = api(
    'GitHub',
    `https://api.github.com/repos/${cfg.repo}`,
    `Bearer ${env.GITHUB_TOKEN}`,
    fetchApi,
    sleep,
  );
  const discord = api(
    'Discord',
    'https://discord.com/api/v10',
    `Bot ${env.DISCORD_BOT_TOKEN}`,
    fetchApi,
    sleep,
  );
  const channel = `/channels/${cfg.channel}`;

  const number = isPR ? event.pull_request.number : Number(env.POLICY_PR_NUMBER);
  if (!Number.isSafeInteger(number) || number <= 0)
    throw new SetupError('알림 대상 번호를 확인하세요.');
  // 예약 실행과 지연된 이벤트 모두 현재 상태를 다시 확인합니다.
  const pr = await gh(`/pulls/${number}`);
  if (!eligible(pr) || (pr.state !== 'open' && !(isPR && pr.merged && event.action === 'closed')))
    return;
  const comment = await stateComment(gh, number, cfg.channel);
  const { state, save } = comment;
  const send = delivery(comment, discord, cfg, number, now);
  const kind = pr.merged ? 'merged' : 'review';
  const needsPM = !pr.merged && hasLabel(pr, 'PM 결정 필요') && !state.pm;
  const review = state.review;

  if (!isPR) {
    if (!review?.id || state.reminded || state.merged || now() - review.time < cfg.hours * 3600000)
      return;
  } else if (state[kind]?.done && !needsPM) return;

  const files = await Array.fromAsync(pages(gh, `/pulls/${number}/files`));
  const diff = policyDiff(files, pr.changed_files);
  if (!diff.areas.length) {
    if (diff.partial) throw new SetupError('전체 파일 목록을 가져오지 못했습니다.');
    return;
  }

  if (!isPR) {
    const path = `${channel}/messages/${review.id}`;
    try {
      const missing = await missingMembers(discord, path, cfg.members);
      if (missing.length) {
        await send('remind', () => ({
          content: `⏰ **정책 변경 확인 부탁드려요!**\n${clip(safe(pr.title), 70)}\n${mentions(missing)} 원래 메시지에 ✅를 눌러 주세요.`,
          users: missing,
          reply: review.id,
        }));
      }
      state.reminded = true;
      await save();
    } catch (error) {
      if (!(error instanceof ApiError && error.service === 'Discord' && error.status === 404))
        throw error;
      log(`#${number} 원본 메시지 또는 채널을 찾을 수 없어 리마인드를 생략했습니다.`);
    }
    return;
  }

  if (!state[kind]?.id) {
    state.guild ??= (await discord(channel)).guild_id;
    if (!state.guild) throw new SetupError('디스코드 서버 채널을 확인하세요.');
    state[kind] ??= { sha: pr.head.sha, parts: 0 };
    const sent = await send(kind, async () => {
      if (state[kind].sha !== pr.head.sha) {
        state[kind].sha = pr.head.sha;
        await save();
      }
      const digest = await summarize(diff, env, fetchApi, log);
      return {
        content: message(pr, kind, diff, digest, cfg),
        roles: kind === 'review' ? [cfg.role] : [],
      };
    });
    state[kind].id = sent.id;
    state[kind].time = Date.parse(sent.timestamp) || now();
    await save();
  }
  const record = state[kind];
  const path = `${channel}/messages/${record.id}`;
  if (needsPM) {
    await send('pm', () => ({
      content: `🙋 PM 결정이 필요해요. ${mentions(cfg.pm)}\n<${pr.html_url}>`,
      users: cfg.pm,
      reply: record.id,
    }));
    state.pm = true;
    await save();
  }
  if (record.done) return;
  if (kind === 'review') await discord(`${path}/reactions/${ACK}/@me`, 'PUT');
  // 메시지 전송 도중 커밋이 바뀌면 서로 다른 버전의 변경 줄을 이어 붙이지 않습니다.
  const parts =
    record.sha === pr.head.sha
      ? threadParts(diff, pr.html_url)
      : [`최신 변경 내역 <${pr.html_url}/files>`];
  if (parts.length) {
    if (!record.thread) {
      const original = await discord(path);
      const thread =
        original.thread ||
        (await discord(`${path}/threads`, 'POST', {
          name: `바뀐 줄 · #${number}`,
          auto_archive_duration: 1440,
        }));
      record.thread = thread.id;
      await save();
    }
    while (record.parts < parts.length) {
      await send(
        `${kind}-${record.parts + 1}`,
        () => ({ content: parts[record.parts] }),
        record.thread,
      );
      record.parts++;
      await save();
    }
  }
  record.done = true;
  await save();
}

function preview() {
  const cfg = { role: '123', hours: 48 };
  const pr = {
    title: '정산 시점 변경 예시',
    body: '## 변경 내용\n- COM-02 정산을 투표 마감부터 요청할 수 있습니다.\n## 근거\n- 예시 정책서',
    html_url: 'https://example.com/policy',
  };
  const diff = policyDiff([
    {
      filename: 'community.md',
      status: 'modified',
      patch: '@@ -1 +1 @@\n-뒤풀이 시작 1분 후\n+투표 마감부터',
    },
  ]);
  for (const kind of ['review', 'merged']) console.log(message(pr, kind, diff, null, cfg), '\n');
  console.log(...threadParts(diff, pr.html_url));
}

if (import.meta.main) {
  if (process.env.DRY_RUN === '1') preview();
  else {
    try {
      const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
      await run(process.env, event, { fetchApi: fetch });
    } catch (error) {
      console.error(
        error instanceof ApiError || error instanceof SetupError
          ? error.message
          : '알림 처리에 실패했습니다. 설정과 봇 댓글을 확인하세요.',
      );
      process.exitCode = 1;
    }
  }
}
