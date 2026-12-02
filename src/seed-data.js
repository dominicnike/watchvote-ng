'use strict';

// Sample INEC-style geography (State -> LGA -> Ward -> Polling Unit) for the demo.
// Coordinates are approximate LGA centres; polling units are scattered around them.
const STATES = [
  { code: '37', name: 'FCT', lgas: [
    { code: '01', name: 'AMAC', lat: 9.05, lng: 7.49 },
    { code: '02', name: 'Bwari', lat: 9.28, lng: 7.38 },
  ] },
  { code: '24', name: 'Lagos', lgas: [
    { code: '10', name: 'Ikeja', lat: 6.60, lng: 3.35 },
    { code: '18', name: 'Surulere', lat: 6.50, lng: 3.35 },
  ] },
  { code: '19', name: 'Kano', lgas: [
    { code: '20', name: 'Kano Municipal', lat: 11.99, lng: 8.52 },
    { code: '31', name: 'Nassarawa', lat: 12.02, lng: 8.56 },
  ] },
  { code: '32', name: 'Rivers', lgas: [
    { code: '17', name: 'Port Harcourt', lat: 4.78, lng: 7.01 },
    { code: '16', name: 'Obio/Akpor', lat: 4.85, lng: 6.98 },
  ] },
  { code: '07', name: 'Benue', lgas: [
    { code: '14', name: 'Makurdi', lat: 7.73, lng: 8.52 },
    { code: '08', name: 'Gboko', lat: 7.32, lng: 9.00 },
  ] },
  { code: '14', name: 'Enugu', lgas: [
    { code: '05', name: 'Enugu North', lat: 6.45, lng: 7.50 },
    { code: '13', name: 'Nsukka', lat: 6.86, lng: 7.40 },
  ] },
];

const WARDS_PER_LGA = 2;
const PUS_PER_WARD = 3;

const NAMES = [
  'Aisha Bello', 'Chinedu Okafor', 'Terver Iorliam', 'Ngozi Eze', 'Ibrahim Musa', 'Funke Adeyemi',
  'Emeka Nwosu', 'Halima Sani', 'Tunde Bakare', 'Blessing Ogbu', 'Sadiq Abubakar', 'Ifeoma Obi',
  'Kemi Afolabi', 'Doo Akaa', 'Uche Nnamdi', 'Zainab Yusuf', 'Segun Ajayi', 'Ebere Chukwu',
];

function mulberry32(seed) {
  return function rand() {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildPollingUnits() {
  const rand = mulberry32(2027);
  const units = [];
  for (const state of STATES) {
    for (const lga of state.lgas) {
      for (let w = 1; w <= WARDS_PER_LGA; w++) {
        const ward = `Ward ${String(w).padStart(2, '0')}`;
        for (let p = 1; p <= PUS_PER_WARD; p++) {
          const code = `${state.code}-${lga.code}-${String(w).padStart(2, '0')}-${String(p).padStart(3, '0')}`;
          units.push({
            code,
            name: `${lga.name} ${ward} PU ${p}`,
            state: state.name,
            lga: lga.name,
            ward,
            lat: +(lga.lat + (rand() - 0.5) * 0.08).toFixed(5),
            lng: +(lga.lng + (rand() - 0.5) * 0.08).toFixed(5),
            registered_voters: 400 + Math.floor(rand() * 1100),
          });
        }
      }
    }
  }
  return units;
}

module.exports = { STATES, NAMES, buildPollingUnits, mulberry32 };
