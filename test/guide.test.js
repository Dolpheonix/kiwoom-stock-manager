// 투자 가이드: 화면의 '#guide/주제' 링크가 실제 주제를 가리키는지, 확인일과 출처가 있는지
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');

test('가이드 주제와 링크', () => {
  const guide = read('guide.html');
  const index = read('index.html');
  const articles = guide.split('<article ').slice(1);
  const topics = articles.map((a) => /data-topic="(\w+)"/.exec(a)[1]);
  assert.deepEqual(topics, ['order', 'hours', 'etf', 'cash', 'cost', 'fx', 'metrics', 'statements', 'earnings', 'chart', 'trend', 'split', 'exit', 'averaging', 'mind', 'longterm', 'autolimit', 'checklist', 'glossary']);
  // 같은 묶음끼리 이어져 있어야 위쪽 묶음 버튼이 한 번씩만 나온다
  const groups = articles.map((a) => /data-group="([^"]+)"/.exec(a)[1]);
  assert.deepEqual(groups.filter((g, i) => g !== groups[i - 1]), ['기초', '돈', '종목', '차트', '위험 관리', '투자 방식', '참고']);
  for (const [, t] of (index + guide).matchAll(/href="#guide\/(\w+)"/g)) assert.ok(topics.includes(t), `없는 주제: ${t}`);
  for (const a of articles) {
    assert.match(a, /data-title="[^"]+"/);
    assert.match(a, /class="src">\d{4}-\d{2}-\d{2} 확인/);
  }
  assert.doesNotMatch(guide, /<script/i);
});
