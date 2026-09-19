/**
 * Minimal S2 cell identification — enough to look up a lat/lng's S2 cell token.
 *
 * We need this for one reason. Google Open Buildings ships a per-S2-cell table
 * of the confidence threshold that achieves 90% precision IN THAT CELL. The
 * per-building `confidence` score is an uncalibrated ranking, not a
 * probability, so a blanket cutoff like 0.65 means something different in
 * central Abuja than it does in rural Niger. Applying the published per-cell
 * threshold is the difference between "90% of these are buildings" and a
 * number that happens to look like one.
 *
 * Only the forward path (lat/lng → cell id → token) is implemented, at a
 * caller-chosen level. Level 4 is what Open Buildings publishes against.
 *
 * Reference: S2 Geometry, S2CellId::FromFaceIJ and the quadratic UV projection.
 */

'use strict';

const MAX_LEVEL = 30;
const POS_BITS = 2 * MAX_LEVEL + 1; // 61
const MAX_SIZE = 1 << MAX_LEVEL; // 2^30

const SWAP_MASK = 0x01;
const INVERT_MASK = 0x02;

/** Hilbert curve: for orientation o, which (i,j) quadrant is at position p. */
const POS_TO_IJ = [
    [0, 1, 3, 2],
    [0, 2, 3, 1],
    [3, 2, 0, 1],
    [3, 1, 0, 2],
];

/** Inverse of POS_TO_IJ: for orientation o, which position holds quadrant ij. */
const IJ_TO_POS = POS_TO_IJ.map((row) => {
    const inv = [0, 0, 0, 0];
    row.forEach((ij, pos) => {
        inv[ij] = pos;
    });
    return inv;
});

const POS_TO_ORIENTATION = [SWAP_MASK, 0, 0, INVERT_MASK | SWAP_MASK];

const toRad = (d) => (d * Math.PI) / 180;

/** Unit sphere coordinates. */
function latLngToXYZ(lat, lng) {
    const phi = toRad(lat);
    const theta = toRad(lng);
    const c = Math.cos(phi);
    return { x: c * Math.cos(theta), y: c * Math.sin(theta), z: Math.sin(phi) };
}

/** Cube face whose axis dominates, then the face-local (u, v). */
function xyzToFaceUV({ x, y, z }) {
    const ax = Math.abs(x);
    const ay = Math.abs(y);
    const az = Math.abs(z);
    let face;
    if (ax >= ay && ax >= az) face = x > 0 ? 0 : 3;
    else if (ay >= az) face = y > 0 ? 1 : 4;
    else face = z > 0 ? 2 : 5;

    let u;
    let v;
    switch (face) {
        case 0: u = y / x; v = z / x; break;
        case 1: u = -x / y; v = z / y; break;
        case 2: u = -x / z; v = -y / z; break;
        case 3: u = z / x; v = y / x; break;
        case 4: u = z / y; v = -x / y; break;
        default: u = -y / z; v = -x / z; break;
    }
    return { face, u, v };
}

/** Quadratic UV→ST projection — the one S2 actually uses. */
function uvToST(u) {
    return u >= 0 ? 0.5 * Math.sqrt(1 + 3 * u) : 1 - 0.5 * Math.sqrt(1 - 3 * u);
}

function stToIJ(s) {
    return Math.max(0, Math.min(MAX_SIZE - 1, Math.floor(s * MAX_SIZE)));
}

/**
 * Cell id as a BigInt at the requested level.
 *
 * id = face << 61 | hilbertPosition << (61 - 2*level) | lowestSetBit
 */
function cellIdAtLevel(lat, lng, level = 4) {
    const lv = Math.max(0, Math.min(MAX_LEVEL, Math.trunc(level)));
    const { face, u, v } = xyzToFaceUV(latLngToXYZ(Number(lat), Number(lng)));
    const iFull = stToIJ(uvToST(u));
    const jFull = stToIJ(uvToST(v));
    const shift = MAX_LEVEL - lv;
    const i = iFull >>> shift;
    const j = jFull >>> shift;

    let orientation = face & SWAP_MASK;
    let pos = 0n;
    for (let k = lv - 1; k >= 0; k--) {
        const iBit = (i >>> k) & 1;
        const jBit = (j >>> k) & 1;
        const quadrant = IJ_TO_POS[orientation][(iBit << 1) | jBit];
        pos = (pos << 2n) | BigInt(quadrant);
        orientation ^= POS_TO_ORIENTATION[quadrant];
    }

    const lsbShift = BigInt(2 * (MAX_LEVEL - lv));
    return (BigInt(face) << BigInt(POS_BITS)) | (pos << (lsbShift + 1n)) | (1n << lsbShift);
}

/** Hex token with trailing zeros stripped, matching S2CellId::ToToken. */
function cellToken(lat, lng, level = 4) {
    const id = cellIdAtLevel(lat, lng, level);
    if (id === 0n) return 'X';
    const hex = id.toString(16).padStart(16, '0');
    const trimmed = hex.replace(/0+$/, '');
    return trimmed || 'X';
}

module.exports = {
    MAX_LEVEL,
    POS_BITS,
    MAX_SIZE,
    POS_TO_IJ,
    IJ_TO_POS,
    POS_TO_ORIENTATION,
    latLngToXYZ,
    xyzToFaceUV,
    uvToST,
    stToIJ,
    cellIdAtLevel,
    cellToken,
};
