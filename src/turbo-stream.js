// Decoder for the "turbo-stream" payload format used by React Router single-fetch
// `.data` endpoints on fortnite.com. Values are stored once in a flat array and
// referenced by index; objects with keys like {"_1": 2} are "pointers" meaning
// `{ array[1]: unflatten(2) }`, arrays hold indices, negatives are special values.

const SPECIAL = {
  '-1': undefined,
  '-2': undefined,
  '-3': NaN,
  '-4': Infinity,
  '-5': undefined,
  '-6': -0,
  '-7': null,
};

function isPointer(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((k) => /^_\d+$/.test(k));
}

export function decodeTurboStream(text) {
  const array = JSON.parse(text);
  const cache = new Map();

  const unflatten = (index) => {
    if (index < 0) {
      const key = String(index);
      return key in SPECIAL ? SPECIAL[key] : null;
    }
    if (cache.has(index)) return cache.get(index);

    const value = array[index];
    if (isPointer(value)) {
      const obj = {};
      cache.set(index, obj);
      for (const [k, v] of Object.entries(value)) {
        obj[array[Number(k.slice(1))]] = unflatten(v);
      }
      return obj;
    }
    if (Array.isArray(value)) {
      const arr = [];
      cache.set(index, arr);
      for (const v of value) arr.push(typeof v === 'number' ? unflatten(v) : v);
      return arr;
    }
    return value;
  };

  return unflatten(0);
}
