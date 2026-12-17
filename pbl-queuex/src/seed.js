import { createDatabase } from './db.js';
import { QueueService } from './queueService.js';

export function seedIfEmpty(db, queueService, { withSampleTokens = true } = {}) {
  const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM offices').get();
  if (countRow && countRow.cnt > 0) {
    return false;
  }

  queueService.createOffice({
    slug: 'registrar',
    name: "Registrar's Office",
    location: 'Main Block, Room 102',
    description: 'Transcripts, bonafide certificates, degree verification, and student records.',
    services: [
      { code_prefix: 'C', name: 'Certificate & Transcript Collection', description: 'Collect ready degree/provisional certificates', avg_service_seconds: 180 },
      { code_prefix: 'V', name: 'Document Verification', description: 'Attestation and official stamp verification', avg_service_seconds: 240 },
      { code_prefix: 'B', name: 'Bonafide & ID Card Request', description: 'Apply for bonafide letters or duplicate ID', avg_service_seconds: 150 },
    ],
    counters: ['Counter 1', 'Counter 2'],
  });

  queueService.createOffice({
    slug: 'accounts',
    name: 'Accounts & Fee Desk',
    location: 'Admin Wing, Ground Floor',
    description: 'Tuition payments, exam fee receipts, refunds, and no-dues clearance.',
    services: [
      { code_prefix: 'F', name: 'Tuition & Exam Fee Payment', description: 'Counter challan, DD, and fee reconciliation', avg_service_seconds: 240 },
      { code_prefix: 'R', name: 'Fee Receipt / Refund Query', description: 'Duplicate receipts and caution deposit refunds', avg_service_seconds: 300 },
      { code_prefix: 'N', name: 'No-Dues Clearance', description: 'Semester or graduation accounts clearance', avg_service_seconds: 180 },
    ],
    counters: ['Counter 1', 'Counter 2'],
  });

  queueService.createOffice({
    slug: 'admissions',
    name: 'Admissions & Scholarships',
    location: 'Block B, Seminar Hall 1',
    description: 'New admissions counseling, scholarship verification, and financial aid.',
    services: [
      { code_prefix: 'A', name: 'Admissions Counseling', description: 'Seat allotment and enrollment queries', avg_service_seconds: 360 },
      { code_prefix: 'S', name: 'Scholarship & Aid Desk', description: 'State/central scholarship document check', avg_service_seconds: 300 },
    ],
    counters: ['Desk A', 'Desk B'],
  });

  if (withSampleTokens) {
    const regSnap = queueService.getOfficeQueueSnapshot('registrar');
    const certSvc = regSnap.services[0];
    const verSvc = regSnap.services[1];
    const bonSvc = regSnap.services[2];
    const counter1 = regSnap.counters[0];

    // Issue and complete 2 earlier tokens to establish live service rate metrics
    const t1 = queueService.issueToken({ officeSlug: 'registrar', serviceId: certSvc.id, visitorName: 'Aarav Mehta', visitorRef: '22CS014' });
    queueService.callNextToken({ officeSlug: 'registrar', counterId: counter1.id });
    queueService.completeToken(t1.id);

    const t2 = queueService.issueToken({ officeSlug: 'registrar', serviceId: verSvc.id, visitorName: 'Priya Nair', visitorRef: '22EC041' });
    queueService.callNextToken({ officeSlug: 'registrar', counterId: counter1.id });
    queueService.completeToken(t2.id);

    // 1 currently called token + 3 waiting in Registrar's Office
    queueService.issueToken({ officeSlug: 'registrar', serviceId: certSvc.id, visitorName: 'Rohan Kulkarni', visitorRef: '23ME019' });
    queueService.callNextToken({ officeSlug: 'registrar', counterId: counter1.id });

    queueService.issueToken({ officeSlug: 'registrar', serviceId: verSvc.id, visitorName: 'Sneha Verma', visitorRef: '23CS088' });
    queueService.issueToken({ officeSlug: 'registrar', serviceId: bonSvc.id, visitorName: 'Kabir Sharma', visitorRef: '24AI007' });
    queueService.issueToken({ officeSlug: 'registrar', serviceId: certSvc.id, visitorName: 'Ananya Iyer', visitorRef: '22IT052' });

    // 2 waiting in Accounts
    const accSnap = queueService.getOfficeQueueSnapshot('accounts');
    queueService.issueToken({ officeSlug: 'accounts', serviceId: accSnap.services[0].id, visitorName: 'Dev Patel', visitorRef: '23EE031' });
    queueService.issueToken({ officeSlug: 'accounts', serviceId: accSnap.services[2].id, visitorName: 'Meera Joshi', visitorRef: '21CS064' });
  }

  return true;
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('seed.js')) {
  const db = createDatabase();
  const qs = new QueueService(db);
  const seeded = seedIfEmpty(db, qs);
  console.log(seeded ? 'QueueX database seeded with demo offices and tokens.' : 'Database already initialized.');
  db.close();
}
