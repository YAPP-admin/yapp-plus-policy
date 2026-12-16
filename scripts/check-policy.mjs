// 정책 문서의 링크, 정책 ID, 반영 상태 번호를 검사합니다. 실행: node scripts/check-policy.mjs
import { existsSync, readdirSync, readFileSync } from 'node:fs';

const ID = /\b(?:MEM|ATT|HOME|SCH|MY|NOTI|BOARD|COM|ADM)-\d{2}\b/g;
const errors = [];
const docs = new Map();
const definedIn = new Map(); // 정책 ID → 정의한 파일
const statusIn = new Map(); // 반영 상태 번호 → 적힌 파일

for (const file of readdirSync('.').filter((name) => name.endsWith('.md'))) {
  // 복사용 예시 안의 경로는 다른 레포 기준이므로 코드 블록을 검사에서 제외합니다.
  // 줄 수는 유지해 오류에 실제 줄 번호를 표시합니다.
  const text = readFileSync(file, 'utf8').replace(/^```[\s\S]*?^```/gm, (block) =>
    block.replace(/[^\n]/g, ''),
  );
  docs.set(file, text.split('\n'));
}

function register(map, key, file, line, label) {
  if (map.has(key))
    errors.push(`${file}:${line} ${label} ${key}이(가) ${map.get(key)}에도 있습니다.`);
  else map.set(key, file);
}

for (const [file, lines] of docs) {
  let section = '';
  lines.forEach((line, index) => {
    if (line.startsWith('## ')) {
      section = line.slice(3).trim();
      const id = section.match(ID)?.[0];
      if (id && section.startsWith(id)) register(definedIn, id, file, index + 1, '정책 ID');
    }
    const status = section === '반영 상태' && line.match(/^\|\s*(\d+)\s*\|/);
    if (status) register(statusIn, Number(status[1]), file, index + 1, '반영 상태 번호');
  });
}

for (const [file, lines] of docs) {
  lines.forEach((line, index) => {
    const at = `${file}:${index + 1}`;
    for (const id of line.match(ID) ?? []) {
      if (!definedIn.has(id)) errors.push(`${at} 정의되지 않은 정책 ID입니다: ${id}`);
    }
    for (const [, label, target] of line.matchAll(/\[([^\]]*)\]\(([^)\s]+)\)/g)) {
      if (/^(?:https?:|mailto:|#)/.test(target)) continue;
      const path = target.split('#')[0].replace(/^\.\//, '');
      if (!existsSync(path)) errors.push(`${at} 링크한 파일이 없습니다: ${target}`);
      for (const id of label.match(ID) ?? []) {
        if (definedIn.has(id) && definedIn.get(id) !== path) {
          errors.push(`${at} ${id}은(는) ${path}가 아니라 ${definedIn.get(id)}에 있습니다.`);
        }
      }
    }
  });
}

if (definedIn.size === 0)
  errors.push('정책 ID를 찾지 못했습니다. 저장소 루트에서 실행했는지 확인하세요.');
for (let number = 1; number <= Math.max(0, ...statusIn.keys()); number += 1) {
  if (!statusIn.has(number)) errors.push(`반영 상태 ${number}번이 없습니다.`);
}

if (errors.length > 0) {
  console.error(errors.join('\n'));
  console.error(`\n정책 문서 검사 실패: ${errors.length}건`);
  process.exit(1);
}
console.log(`정책 문서 검사 통과: 정책 ID ${definedIn.size}개, 반영 상태 ${statusIn.size}개`);
