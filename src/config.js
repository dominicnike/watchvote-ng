'use strict';

// All 22 parties currently on INEC's statutory register (inecnigeria.org/parties),
// by acronym, so collation/PVT/dashboard show every registered party, not a subset.
const PARTIES = [
  'A', 'AA', 'ADP', 'APP', 'AAC', 'ADC', 'APC', 'APGA', 'APM', 'BP', 'DLA',
  'LP', 'NDP', 'NRM', 'NNPP', 'NDC', 'PDP', 'PRP', 'SDP', 'YPP', 'YP', 'ZLP',
];

const INCIDENT_TYPES = {
  VIOLENCE: 'Violence / thuggery',
  VOTE_BUYING: 'Vote buying',
  INTIMIDATION: 'Voter intimidation',
  BALLOT_SNATCHING: 'Ballot box snatching',
  BVAS_FAILURE: 'BVAS malfunction',
  MISSING_MATERIALS: 'Missing / insufficient materials',
  LATE_OPENING: 'Late opening',
  UNDERAGE: 'Underage voting',
  OFFICIAL_MISCONDUCT: 'Official misconduct',
  RESULT_TAMPERING: 'Result tampering / altered EC8A',
  OTHER: 'Other',
};

// Short codes used in SMS reports, e.g. "INC 24-10-01-001 BUY 2 agents sharing cash"
const SMS_INCIDENT_CODES = {
  VIOL: 'VIOLENCE',
  BUY: 'VOTE_BUYING',
  INTIM: 'INTIMIDATION',
  SNATCH: 'BALLOT_SNATCHING',
  BVAS: 'BVAS_FAILURE',
  MAT: 'MISSING_MATERIALS',
  LATE: 'LATE_OPENING',
  UNDER: 'UNDERAGE',
  OFF: 'OFFICIAL_MISCONDUCT',
  TAMP: 'RESULT_TAMPERING',
  OTH: 'OTHER',
};

const SEVERITY = { 1: 'Low', 2: 'Medium', 3: 'High' };

const PHASES = [
  {
    id: 'arrival',
    label: 'Arrival & setup',
    questions: [
      { id: 'arrived_at', label: 'Time you arrived', type: 'time' },
      { id: 'officials_present', label: 'Number of INEC officials present', type: 'number' },
      { id: 'materials_complete', label: 'All sensitive materials present?', type: 'yesno' },
      { id: 'bvas_present', label: 'BVAS device present?', type: 'yesno' },
      { id: 'security_present', label: 'Security personnel present?', type: 'yesno' },
      { id: 'party_agents_present', label: 'Number of party agents present', type: 'number' },
    ],
  },
  {
    id: 'opening',
    label: 'Opening',
    questions: [
      { id: 'opened_at', label: 'Time accreditation/voting started', type: 'time' },
      { id: 'bvas_working', label: 'BVAS working properly?', type: 'yesno' },
      { id: 'ballot_boxes_shown_empty', label: 'Ballot boxes shown empty before voting?', type: 'yesno' },
      { id: 'secret_cubicle', label: 'Voting cubicle ensures secrecy?', type: 'yesno' },
    ],
  },
  {
    id: 'voting',
    label: 'Accreditation & voting',
    questions: [
      { id: 'voters_in_queue', label: 'Approx. voters in queue', type: 'number' },
      { id: 'accredited_so_far', label: 'Voters accredited so far', type: 'number' },
      { id: 'bvas_failures', label: 'Any BVAS failures?', type: 'yesno' },
      { id: 'pwd_assisted', label: 'PWDs / elderly / pregnant women given priority?', type: 'yesno' },
      { id: 'secrecy_maintained', label: 'Secrecy of the ballot maintained?', type: 'yesno' },
      { id: 'notes', label: 'Notes', type: 'text' },
    ],
  },
  {
    id: 'closing',
    label: 'Closing & counting',
    questions: [
      { id: 'closed_at', label: 'Time polls closed', type: 'time' },
      { id: 'queue_allowed', label: 'Voters in queue at close allowed to vote?', type: 'yesno' },
      { id: 'counting_public', label: 'Counting done publicly?', type: 'yesno' },
      { id: 'agents_signed', label: 'Party agents signed EC8A?', type: 'yesno' },
      { id: 'ec60e_posted', label: 'EC60E (result poster) displayed at the PU?', type: 'yesno' },
      { id: 'irev_upload_observed', label: 'Result upload to IReV observed?', type: 'yesno' },
    ],
  },
  {
    id: 'collation',
    label: 'Collation centre',
    questions: [
      { id: 'collation_centre', label: 'Collation centre (ward/LGA)', type: 'text' },
      { id: 'arrived_at', label: 'Time you arrived', type: 'time' },
      { id: 'process_transparent', label: 'Process transparent and orderly?', type: 'yesno' },
      { id: 'discrepancies_noted', label: 'Discrepancies vs. polling unit results?', type: 'yesno' },
      { id: 'notes', label: 'Notes', type: 'text' },
    ],
  },
];

const LIMITS = {
  maxBodyBytes: 40 * 1024 * 1024,
  maxMediaItems: 5,
  maxMediaBytes: 15 * 1024 * 1024,
  gpsToleranceKm: 1,
  highTurnout: 0.9,
};

// Public pages this tool is allowed to watch — INEC's own published result portal
// (IReV) and site, exactly as any visitor's browser would see them. No login,
// scraping of non-public data, or backend/API access is performed.
const IREV_WATCH_SOURCES = [
  { label: 'IReV – latest uploads', url: 'https://inecelectionresults.ng/elections/latest' },
  { label: 'IReV – election types', url: 'https://inecelectionresults.ng/elections/types' },
  { label: 'INEC – press releases', url: 'https://www.inecnigeria.org/' },
];

module.exports = { PARTIES, INCIDENT_TYPES, SMS_INCIDENT_CODES, SEVERITY, PHASES, LIMITS, IREV_WATCH_SOURCES };
