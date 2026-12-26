/* Places are { lat, lng }; an area is a list of [lat, lng] corners. */
const isPlace = (p) =>
  p != null && typeof p === 'object' && Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180 && !(p.lat === 0 && p.lng === 0);

const inside = (p, area) => {
  let hit = false;
  for (let i = 0, j = area.length - 1; i < area.length; j = i++) {
    const [ay, ax] = area[i];
    const [by, bx] = area[j];
    if (ay > p.lat !== by > p.lat && p.lng < ((bx - ax) * (p.lat - ay)) / (by - ay) + ax) hit = !hit;
  }
  return hit;
};

const km = (a, b) => {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
};

const cross = (o, a, b) => (a[1] - o[1]) * (b[0] - o[0]) - (a[0] - o[0]) * (b[1] - o[1]);
const crosses = (a, b, c, d) => cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0;

/** Corners as [lat, lng], or GeoJSON (a Polygon, a Feature, or a FeatureCollection holding one). Returns { area } or { error }. */
const readArea = (raw) => {
  let g = raw;
  if (g?.type === 'FeatureCollection') {
    if (g.features?.length !== 1) return { error: 'The file must hold one area only' };
    [g] = g.features;
  }
  if (g?.type === 'Feature') g = g.geometry;
  let ring = g;
  if (g && !Array.isArray(g)) {
    if (g.type !== 'Polygon' || !Array.isArray(g.coordinates)) return { error: 'The area must be a GeoJSON Polygon' };
    if (g.coordinates.length !== 1) return { error: 'An area with holes in it is not supported' };
    ring = Array.isArray(g.coordinates[0]) ? g.coordinates[0].map((c) => (Array.isArray(c) ? [c[1], c[0]] : null)) : null; // GeoJSON is longitude first
  }
  if (!Array.isArray(ring)) return { error: 'That is not an area' };
  const area = ring.map((c) => (Array.isArray(c) ? [Number(c[0]), Number(c[1])] : [NaN, NaN]));
  const last = area[area.length - 1];
  if (area.length > 3 && last[0] === area[0][0] && last[1] === area[0][1]) area.pop();
  if (area.length < 3) return { error: 'An area needs at least 3 corners' };
  if (area.length > 300) return { error: 'An area can have 300 corners at most' };
  if (!area.every(([lat, lng]) => isPlace({ lat, lng }))) return { error: 'A corner is not a real place' };
  for (let i = 0; i < area.length; i++) {
    for (let j = i + 2; j < area.length; j++) {
      if (i === 0 && j === area.length - 1) continue;
      if (crosses(area[i], area[i + 1], area[j], area[(j + 1) % area.length])) return { error: 'The edge of the area crosses itself' };
    }
  }
  return { area };
};

module.exports = { isPlace, inside, km, readArea };
