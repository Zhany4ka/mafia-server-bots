'use strict';
const assert = require('assert');
const { encodePayload, decodePayload, shiftStr } = require('../codec');

const original = {
  login: 'player1',
  language: 'en',
  kazakh: 'Сәлем, қала!',
  money: 123,
  flag: true,
  empty: '',
  nested: { a: 'hello', n: 5, b: false, arr: [1, 2, 3] },
  big: [1, 2, 3, 4, 5, 6],
  objs: [{ x: 1, s: 'ab' }, { x: 2, s: 'cd' }],
  objs5: [{ a: 1 }, { a: 2 }, { a: 3 }, { a: 4 }, { a: 5 }],
  emptyArr: [],
  russian: 'Привет, мафия!',
  neg: -1,
};

// Exercise both the wire encoding and the JSON transport.
const enc = encodePayload(JSON.parse(JSON.stringify(original)), 137);
const dec = decodePayload(JSON.parse(JSON.stringify(enc)));
assert.deepStrictEqual(dec, original);
console.log('roundtrip OK, shift sample=', enc.lfm5, 'top keys:', Object.keys(enc).slice(0, 3));

// Test encodePayload with array (ResultLogin shape)
const arr = [{ login: 'u', money: 5 }, 'x'];
const encArr = encodePayload(JSON.parse(JSON.stringify(arr)), 180);
console.log('array first elem has lfm5:', encArr[0].lfm5 === 180, 'len', encArr.length);
// top-level array primitives stay raw
const decArr = decodePayload(JSON.parse(JSON.stringify(encArr)));
assert.deepStrictEqual(decArr, arr);
console.log('array roundtrip OK');
// array of objects
const arrObj = [{ login: 'u', money: 5 }, { login: 'v', money: 6 }];
const encArr2 = encodePayload(JSON.parse(JSON.stringify(arrObj)), 180);
assert.deepStrictEqual(decodePayload(JSON.parse(JSON.stringify(encArr2))), arrObj);
console.log('array-of-objects roundtrip OK');
console.log('shiftStr', JSON.stringify(shiftStr(shiftStr('abc', 120), -120)));
