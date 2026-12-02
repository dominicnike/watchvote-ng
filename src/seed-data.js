'use strict';

// Sample INEC-style geography (State -> LGA -> Ward -> Polling Unit) for the demo.
// Coordinates are approximate LGA centres; polling units are scattered around them.
// This covers all 36 states + FCT (with 2 representative LGAs each) so every state appears
// in the demo. It is still synthetic sample data, NOT the full official ~176,846-PU INEC
// register (INEC does not publish that as an open bulk dataset) — see README for details.
const STATES = [
  { code: '01', name: 'Abia', lgas: [
    { code: '01', name: 'Umuahia North', lat: 5.5333, lng: 7.4833 },
    { code: '02', name: 'Aba North', lat: 5.1167, lng: 7.3667 },
  ] },
  { code: '02', name: 'Adamawa', lgas: [
    { code: '01', name: 'Yola North', lat: 9.2000, lng: 12.4833 },
    { code: '02', name: 'Mubi North', lat: 10.2676, lng: 13.2609 },
  ] },
  { code: '03', name: 'Akwa Ibom', lgas: [
    { code: '01', name: 'Uyo', lat: 5.0333, lng: 7.9167 },
    { code: '02', name: 'Eket', lat: 4.6333, lng: 7.9500 },
  ] },
  { code: '04', name: 'Anambra', lgas: [
    { code: '01', name: 'Awka South', lat: 6.2101, lng: 7.0699 },
    { code: '02', name: 'Onitsha North', lat: 6.1667, lng: 6.7833 },
  ] },
  { code: '05', name: 'Bauchi', lgas: [
    { code: '01', name: 'Bauchi', lat: 10.3158, lng: 9.8442 },
    { code: '02', name: 'Tafawa Balewa', lat: 10.0333, lng: 9.7333 },
  ] },
  { code: '06', name: 'Bayelsa', lgas: [
    { code: '01', name: 'Yenagoa', lat: 4.9267, lng: 6.2676 },
    { code: '02', name: 'Ogbia', lat: 4.9333, lng: 6.3000 },
  ] },
  { code: '07', name: 'Benue', lgas: [
    { code: '01', name: 'Makurdi', lat: 7.7300, lng: 8.5200 },
    { code: '02', name: 'Gboko', lat: 7.3200, lng: 9.0000 },
  ] },
  { code: '08', name: 'Borno', lgas: [
    { code: '01', name: 'Maiduguri', lat: 11.8333, lng: 13.1500 },
    { code: '02', name: 'Jere', lat: 11.7500, lng: 13.1667 },
  ] },
  { code: '09', name: 'Cross River', lgas: [
    { code: '01', name: 'Calabar Municipal', lat: 4.9500, lng: 8.3167 },
    { code: '02', name: 'Calabar South', lat: 4.9167, lng: 8.3333 },
  ] },
  { code: '10', name: 'Delta', lgas: [
    { code: '01', name: 'Warri South', lat: 5.5167, lng: 5.7500 },
    { code: '02', name: 'Oshimili South', lat: 6.2000, lng: 6.7333 },
  ] },
  { code: '11', name: 'Ebonyi', lgas: [
    { code: '01', name: 'Abakaliki', lat: 6.3249, lng: 8.1137 },
    { code: '02', name: 'Afikpo North', lat: 5.8934, lng: 7.9222 },
  ] },
  { code: '12', name: 'Edo', lgas: [
    { code: '01', name: 'Oredo', lat: 6.3350, lng: 5.6037 },
    { code: '02', name: 'Egor', lat: 6.3667, lng: 5.5833 },
  ] },
  { code: '13', name: 'Ekiti', lgas: [
    { code: '01', name: 'Ado Ekiti', lat: 7.6167, lng: 5.2167 },
    { code: '02', name: 'Ikere', lat: 7.5000, lng: 5.2333 },
  ] },
  { code: '14', name: 'Enugu', lgas: [
    { code: '01', name: 'Enugu North', lat: 6.4500, lng: 7.5000 },
    { code: '02', name: 'Nsukka', lat: 6.8600, lng: 7.4000 },
  ] },
  { code: '15', name: 'Gombe', lgas: [
    { code: '01', name: 'Gombe', lat: 10.2833, lng: 11.1667 },
    { code: '02', name: 'Kaltungo', lat: 9.8167, lng: 11.3083 },
  ] },
  { code: '16', name: 'Imo', lgas: [
    { code: '01', name: 'Owerri Municipal', lat: 5.4833, lng: 7.0333 },
    { code: '02', name: 'Orlu', lat: 5.7833, lng: 7.0333 },
  ] },
  { code: '17', name: 'Jigawa', lgas: [
    { code: '01', name: 'Dutse', lat: 11.7564, lng: 9.3384 },
    { code: '02', name: 'Hadejia', lat: 12.4500, lng: 10.0333 },
  ] },
  { code: '18', name: 'Kaduna', lgas: [
    { code: '01', name: 'Kaduna North', lat: 10.5167, lng: 7.4333 },
    { code: '02', name: 'Zaria', lat: 11.0667, lng: 7.7000 },
  ] },
  { code: '19', name: 'Kano', lgas: [
    { code: '01', name: 'Kano Municipal', lat: 11.9900, lng: 8.5200 },
    { code: '02', name: 'Nassarawa', lat: 12.0200, lng: 8.5600 },
  ] },
  { code: '20', name: 'Katsina', lgas: [
    { code: '01', name: 'Katsina', lat: 12.9908, lng: 7.6018 },
    { code: '02', name: 'Daura', lat: 13.0333, lng: 8.3167 },
  ] },
  { code: '21', name: 'Kebbi', lgas: [
    { code: '01', name: 'Birnin Kebbi', lat: 12.4535, lng: 4.1975 },
    { code: '02', name: 'Argungu', lat: 12.7500, lng: 4.5167 },
  ] },
  { code: '22', name: 'Kogi', lgas: [
    { code: '01', name: 'Lokoja', lat: 7.8023, lng: 6.7337 },
    { code: '02', name: 'Okene', lat: 7.5464, lng: 6.2338 },
  ] },
  { code: '23', name: 'Kwara', lgas: [
    { code: '01', name: 'Ilorin West', lat: 8.5000, lng: 4.5500 },
    { code: '02', name: 'Offa', lat: 8.1500, lng: 4.7167 },
  ] },
  { code: '24', name: 'Lagos', lgas: [
    { code: '01', name: 'Ikeja', lat: 6.6000, lng: 3.3500 },
    { code: '02', name: 'Surulere', lat: 6.5000, lng: 3.3500 },
  ] },
  { code: '25', name: 'Nasarawa', lgas: [
    { code: '01', name: 'Lafia', lat: 8.4939, lng: 8.5168 },
    { code: '02', name: 'Keffi', lat: 8.8500, lng: 7.8667 },
  ] },
  { code: '26', name: 'Niger', lgas: [
    { code: '01', name: 'Chanchaga', lat: 9.6139, lng: 6.5569 },
    { code: '02', name: 'Bida', lat: 9.0833, lng: 6.0167 },
  ] },
  { code: '27', name: 'Ogun', lgas: [
    { code: '01', name: 'Abeokuta South', lat: 7.1475, lng: 3.3619 },
    { code: '02', name: 'Ijebu Ode', lat: 6.8206, lng: 3.9181 },
  ] },
  { code: '28', name: 'Ondo', lgas: [
    { code: '01', name: 'Akure South', lat: 7.2500, lng: 5.2000 },
    { code: '02', name: 'Ondo West', lat: 7.1000, lng: 4.8333 },
  ] },
  { code: '29', name: 'Osun', lgas: [
    { code: '01', name: 'Osogbo', lat: 7.7667, lng: 4.5667 },
    { code: '02', name: 'Ife Central', lat: 7.4833, lng: 4.5667 },
  ] },
  { code: '30', name: 'Oyo', lgas: [
    { code: '01', name: 'Ibadan North', lat: 7.3775, lng: 3.9470 },
    { code: '02', name: 'Ogbomosho North', lat: 8.1333, lng: 4.2500 },
  ] },
  { code: '31', name: 'Plateau', lgas: [
    { code: '01', name: 'Jos North', lat: 9.9167, lng: 8.9000 },
    { code: '02', name: 'Jos South', lat: 9.8167, lng: 8.8833 },
  ] },
  { code: '32', name: 'Rivers', lgas: [
    { code: '01', name: 'Port Harcourt', lat: 4.7800, lng: 7.0100 },
    { code: '02', name: 'Obio/Akpor', lat: 4.8500, lng: 6.9800 },
  ] },
  { code: '33', name: 'Sokoto', lgas: [
    { code: '01', name: 'Sokoto North', lat: 13.0622, lng: 5.2339 },
    { code: '02', name: 'Sokoto South', lat: 13.0500, lng: 5.2500 },
  ] },
  { code: '34', name: 'Taraba', lgas: [
    { code: '01', name: 'Jalingo', lat: 8.9000, lng: 11.3667 },
    { code: '02', name: 'Wukari', lat: 7.8500, lng: 9.7833 },
  ] },
  { code: '35', name: 'Yobe', lgas: [
    { code: '01', name: 'Damaturu', lat: 11.7471, lng: 11.9609 },
    { code: '02', name: 'Potiskum', lat: 11.7069, lng: 11.0785 },
  ] },
  { code: '36', name: 'Zamfara', lgas: [
    { code: '01', name: 'Gusau', lat: 12.1704, lng: 6.6641 },
    { code: '02', name: 'Kaura Namoda', lat: 12.5944, lng: 6.5831 },
  ] },
  { code: '37', name: 'FCT', lgas: [
    { code: '01', name: 'AMAC', lat: 9.0500, lng: 7.4900 },
    { code: '02', name: 'Bwari', lat: 9.2800, lng: 7.3800 },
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
