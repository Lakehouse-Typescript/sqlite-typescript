// Operations whose exact integer width or representation matters to the translated engine.
const scratch = new DataView(new ArrayBuffer(8));
export function intBits(x: number) {
  scratch.setFloat32(0, x, true);
  return scratch.getInt32(0, true);
}
export function floatBits(x: number) {
  scratch.setInt32(0, x, true);
  return scratch.getFloat32(0, true);
}
export function longBits(x: number) {
  scratch.setFloat64(0, x, true);
  return scratch.getBigInt64(0, true);
}
export function doubleBits(x: bigint) {
  scratch.setBigInt64(0, x, true);
  return scratch.getFloat64(0, true);
}
export function copySign(x: number, y: number) {
  return y < 0 || Object.is(y, -0) ? -Math.abs(x) : Math.abs(x);
}
export function ctz(x: number) {
  return x === 0 ? 32 : 31 - Math.clz32(x & -x);
}
export function clz64(x: bigint) {
  const upper = Number(x >> 32n);
  return BigInt(upper ? Math.clz32(upper) : 32 + Math.clz32(Number(x)));
}
export function popcount(x: bigint) {
  let n = 0n;
  for (x = BigInt.asUintN(64, x); x; x &= x - 1n) n++;
  return n;
}
export function rotl(x: number, n: number) {
  return (x << n) | (x >>> -n);
}
export function rotl64(x: bigint, n: bigint) {
  n &= 63n;
  return BigInt.asIntN(64, (x << n) | (BigInt.asUintN(64, x) >> (64n - n)));
}
export function truncateInt(x: number) {
  return Math.min(2147483647, Math.max(-2147483648, x)) | 0;
}
export function truncateUint(x: number) {
  return Math.min(4294967295, Math.max(0, x)) | 0;
}
export function truncateLong(x: number) {
  if (x >= 2 ** 63) return (1n << 63n) - 1n;
  if (x <= -(2 ** 63)) return -(1n << 63n);
  return BigInt(Math.trunc(x || 0));
}
export function truncateUlong(x: number) {
  if (x >= 2 ** 64) return -1n;
  return x > 0 ? BigInt.asIntN(64, BigInt(Math.trunc(x))) : 0n;
}
