import assert from 'node:assert/strict';
import { collapseSpaces, normalizeText, splitSentences, tokenize, oneLine, clampInt } from '../src/util.js';
import { SHA } from '../src/hash.js';

/* نرمال‌سازی فارسی: ی/ک، ارقام، ZWNJ، اعراب */
assert.equal(normalizeText('مي‌گردِ ۱۶'), 'میگرد 16');
assert.equal(normalizeText('كك'), 'کک');
assert.equal(normalizeText('عنوان\u200cمیان\u200cجمله'), 'عنوانمیانجمله', 'ZWNJ حذف شود');
assert.equal(normalizeText('١٢٣'), '123');

/* فشرده‌سازی فاصله */
assert.equal(collapseSpaces('a \n\n\n  b\r\nc'), 'a\nb\nc', 'چند خط خالی → یک خط');
assert.equal(collapseSpaces('x     y'), 'x y');

/* جمله‌بندی: نقطهٔ اعشاری نباید جمله را بشکند */
const sents = splitSentences('قیمت 1.25 تومان است. این جمله دوم است؟ بله!');
assert.ok(sents.length >= 3, `جمله‌ها: ${JSON.stringify(sents)}`);
assert.ok(sents.some((s) => s.includes('1.25')), 'عدد اعشاری سالم ماند');

/* توکن‌ها */
const toks = tokenize('میلگرد A400 وزن هر متر ۱۶ کیلو');
assert.ok(toks.includes('میلگرد'));
assert.ok(toks.includes('a400'));

/* oneLine و clampInt */
assert.equal(oneLine('  a   b  '), 'a b');
assert.equal(oneLine('x'.repeat(50), 10).length, 10);
assert.equal(clampInt('200', 1, 168, 24), 168);
assert.equal(clampInt(undefined, 1, 168, 24), 24);
assert.equal(clampInt('5', 1, 168, 24), 5);

/* هش پایدار و تفکیک‌پذیر */
const a = SHA('hello world');
assert.equal(a, SHA('hello world'));
assert.notEqual(a, SHA('hello worlD'));
assert.match(a, /^[0-9a-f]{16}$/);

console.log('✅ util.test.js — نرمال‌سازی، جمله‌بندی، توکن، هش');
