const assert = require('node:assert/strict');
const test = require('node:test');
const { canonicalize, recall } = require('../www/memory');

const old = { id: 'old', date: '2026-09-10', text: 'Ей нравится Майнкрафт', category: 'Вкусы' };
const repeated = { id: 'repeat', date: '2026-12-10', text: 'Кави любит Minecraft', category: 'Игры' };

test('same preference across folders keeps its original date and ID', () => {
  const unrelated = { id: 'other', date: old.date, text: 'Кави не любит Minecraft', category: old.category };
  const archive = canonicalize([repeated, old, unrelated]);
  assert.deepEqual(archive.map(item => item.id), ['old', 'other']);
  assert.equal(archive[0].date, old.date);
});

test('topical old records outrank a larger set of new unrelated entries', () => {
  const archive = [old, ...Array.from({ length: 40 }, (_, i) => ({
    id: 'new-' + i, date: repeated.date, text: 'Выбрала новые обои ' + i,
  }))];
  assert.equal(recall(archive, 'Вернусь в Minecraft')[0]?.id, 'old');
  assert.deepEqual(recall(archive, 'Как отправить чертёж?'), []);
});
