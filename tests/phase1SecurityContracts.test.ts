import { afterEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { app } from '../index.ts';
import { s3Client, getObjectBuffer, storeVerifiedObject, generatePresignedUrl } from '../utilities/r2.ts';
import { validateUploadBytes, isVerifiedClinicalAttachment } from '../utilities/uploadPolicy.ts';
import { Organization } from '../models/Organization.ts';
import { OrgMember } from '../models/OrgMember.ts';
import { Location } from '../models/Location.ts';
import { Patient } from '../models/Patient.ts';
import { User } from '../models/User.ts';
import { UploadIntent } from '../models/UploadIntent.ts';
import { DocumentUpload } from '../models/DocumentUpload.ts';
import { createAuthSession, generateAccessToken } from '../utilities/helpers.ts';
import { handleClinicalWebSocket, sendToLocationClinicalLocally, resolveWebSocketAuth, observeSyntheticClinicalBroadcast, CANARY_LOCATION_ID } from '../notifications/websocket.ts';
import { revokeUserSessions } from '../utilities/sessionResolver.ts';
import { escapeCsv } from '../services/ReportExportService.ts';
import mongoose from 'mongoose';
import sharp from 'sharp';
import { analyticsPath, referrerOrigin } from '../utilities/trafficPrivacy.ts';
import { scrubTelemetry } from '../utilities/telemetry.ts';
import { sanitizeMiddleware } from '../middleware/sanitize.ts';
import { LabOrder } from '../models/LabOrder.ts';
import { ObservationScore } from '../models/ObservationScore.ts';
import { ClinicalSearchService } from '../services/ClinicalSearchService.ts';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
const png = await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 31, g: 92, b: 82, alpha: 0.5 } } }).png().toBuffer();

describe('Phase 1 file and clinical authority', () => {
  it('rejects sessionless private websocket tokens in the test environment too', async () => {
    const user = await User.create({ name: 'Sessionless fixture', role: 'root', email: 'sessionless-socket@example.test' });
    const token = generateAccessToken({ id: user.id, role: 'root', email: user.email! });
    expect(await resolveWebSocketAuth({ headers: { authorization: `Bearer ${token}` }, cookies: {}, query: {} } as any)).toBeNull();
  });

  it('isolates diagnostic observers from real clinical events and removes them after use', () => {
    const listener = vi.fn();
    const stop = observeSyntheticClinicalBroadcast(listener);
    const payload = { type: 'CLINICAL_PANIC_ALERT' as const, data: { isCanary: true, canaryToken: 'diagnostic' } };
    sendToLocationClinicalLocally('111111111111111111111111', payload);
    expect(listener).not.toHaveBeenCalled();
    sendToLocationClinicalLocally(CANARY_LOCATION_ID, payload);
    expect(listener).toHaveBeenCalledExactlyOnceWith(payload);
    stop();
    sendToLocationClinicalLocally(CANARY_LOCATION_ID, payload);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('uses one base64 upload representation and rejects removed aliases', async () => {
    const org = await Organization.create({ name: 'Canonical upload fixture', city: 'Pune' });
    const user = await User.create({ name: 'Canonical upload operator', role: 'root', email: 'canonical-upload@example.test' });
    const auth = await createAuthSession({ id: user.id, role: 'root', email: user.email!, organization_id: org.id });
    vi.spyOn(s3Client, 'send').mockResolvedValue({} as never);
    const request = { method: 'POST' as const, cookies: { access_token: auth.accessToken }, payload: {
      originalFilename: 'fixture.png', contentType: 'image/png', contentClass: 'avatar', base64Data: png.toString('base64'),
    } };
    const response = await app.inject({ ...request, url: '/api/uploads/base64' });
    expect(response.statusCode, response.body).toBe(200);
    expect(Object.keys(response.json().data).sort()).toEqual(['intentId', 'objectKey']);
    expect(response.json().data.objectKey).toContain('/verified/');
    expect((await app.inject({ ...request, url: '/api/upload-base64' })).statusCode).toBe(404);
    expect((await app.inject({ ...request, url: '/api/get-upload-url' })).statusCode).toBe(404);
    const invalid = await app.inject({ ...request, url: '/api/uploads/base64', payload: { fileName: 'fixture.png', contentType: 'image/png', base64: png.toString('base64') } });
    expect(invalid.statusCode).toBe(400);
  });

  it('scopes Root staff-photo uploads to an explicit organization and keeps tenant overrides forbidden', async () => {
    const org = await Organization.create({ name: 'Selected staff organization', city: 'Pune' });
    const foreign = await Organization.create({ name: 'Different staff organization', city: 'Surat' });
    const root = await User.create({ name: 'Platform staff manager', role: 'root', email: 'root-avatar@example.test' });
    const rootAuth = await createAuthSession({ id: root.id, role: 'root', email: root.email! });
    const source = await sharp(png).withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><svg>Illustrative provenance</svg></x:xmpmeta>').png().toBuffer();
    const payload = { originalFilename: 'staff.png', contentType: 'image/png', contentClass: 'avatar', base64Data: source.toString('base64') };
    vi.spyOn(s3Client, 'send').mockResolvedValue({} as never);
    const request = { method: 'POST' as const, url: '/api/uploads/base64', cookies: { access_token: rootAuth.accessToken } };
    expect((await app.inject({ ...request, payload })).statusCode).toBe(400);
    const uploaded = await app.inject({ ...request, payload: { ...payload, organizationId: org.id } });
    expect(uploaded.statusCode, uploaded.body).toBe(200);
    const saved = await UploadIntent.findById(uploaded.json().data.intentId);
    expect(saved?.organizationId.toString()).toBe(org.id);
    expect(saved?.contentClass).toBe('avatar');
    expect(saved?.patientId).toBeUndefined();
    expect(uploaded.json().data.objectKey).toContain(`tenants/${org.id}/verified/`);
    const stored = vi.mocked(s3Client.send).mock.calls.map(([command]) => (command as any).input).find(input => Buffer.isBuffer(input.Body));
    expect((await sharp(stored.Body).metadata()).xmp).toBeUndefined();
    expect((await app.inject({ ...request, payload: { ...payload, organizationId: 'bad-id' } })).statusCode).toBe(400);
    expect((await app.inject({ ...request, payload: { ...payload, organizationId: new mongoose.Types.ObjectId().toString() } })).statusCode).toBe(404);
    const admin = await User.create({ name: 'Tenant staff manager', role: 'admin', email: 'admin-avatar@example.test' });
    await OrgMember.create({ userId: admin._id, organizationId: org._id, role: 'admin' });
    const adminAuth = await createAuthSession({ id: admin.id, role: 'admin', email: admin.email!, organization_id: org.id });
    const adminRequest = { ...request, cookies: { access_token: adminAuth.accessToken } };
    expect((await app.inject({ ...adminRequest, payload: { ...payload, organizationId: foreign.id } })).statusCode).toBe(403);
    expect((await app.inject({ ...adminRequest, payload: { ...payload, organizationId: org.id } })).statusCode).toBe(200);
    const patient = await User.create({ name: 'Patient', role: 'patient', email: 'patient-avatar@example.test' });
    const patientAuth = await createAuthSession({ id: patient.id, role: 'patient', email: patient.email! });
    expect((await app.inject({ ...request, cookies: { access_token: patientAuth.accessToken }, payload: { ...payload, organizationId: org.id } })).statusCode).toBe(400);
  });

  it('requires the matching explicit Root organization during avatar verification and download', async () => {
    const org = await Organization.create({ name: 'Scoped photo workflow', city: 'Pune' });
    const other = await Organization.create({ name: 'Other photo workflow', city: 'Surat' });
    const root = await User.create({ name: 'Platform photo operator', role: 'root', email: 'root-photo-flow@example.test' });
    const auth = await createAuthSession({ id: root.id, role: 'root', email: root.email! });
    const cookies = { access_token: auth.accessToken };
    const created = await app.inject({ method: 'POST', url: '/api/uploads/intent', cookies, payload: { originalFilename: 'staff.png', contentType: 'image/png', contentClass: 'avatar', fileSizeBytes: png.length, organizationId: org.id } });
    expect(created.statusCode, created.body).toBe(201);
    const intentId = created.json().data.intentId;
    const send = vi.spyOn(s3Client, 'send').mockImplementation(async (command: any) => command.input.Body ? {} : { Body: Readable.from([png]), ContentLength: png.length } as any);
    expect((await app.inject({ method: 'POST', url: '/api/uploads/verify', cookies, payload: { intentId } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/uploads/verify?organizationId=${other.id}`, cookies, payload: { intentId } })).statusCode).toBe(403);
    expect(send).not.toHaveBeenCalled();
    const verified = await app.inject({ method: 'POST', url: `/api/uploads/verify?organizationId=${org.id}`, cookies, payload: { intentId } });
    expect(verified.statusCode, verified.body).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/api/uploads/download/${intentId}?organizationId=${other.id}`, cookies })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/uploads/download/${intentId}?organizationId=${org.id}`, cookies })).statusCode).toBe(200);
  });
  it('accepts only a verified attachment matching the lab patient and organization', async () => {
    const org = new mongoose.Types.ObjectId(), patient = new mongoose.Types.ObjectId(), user = new mongoose.Types.ObjectId();
    const key = `tenants/${org}/verified/lab-fixture.pdf`;
    await UploadIntent.create({ organizationId: org, patientId: patient, userId: user, objectKey: key, originalFileName: 'fixture.pdf',
      contentClass: 'lab_report', permittedMimeTypes: ['application/pdf'], maxSizeBytes: 100, status: 'completed', magicBytesVerified: true, malwareClean: true });
    expect(await isVerifiedClinicalAttachment(key, org, patient)).toBe(true);
    expect(await isVerifiedClinicalAttachment(key, org, new mongoose.Types.ObjectId())).toBe(false);
    expect(await isVerifiedClinicalAttachment('data:application/pdf;base64,fixture', org, patient)).toBe(false);
    expect(await isVerifiedClinicalAttachment('https://foreign.example.test/fixture.pdf', org, patient)).toBe(false);
    expect(await isVerifiedClinicalAttachment('', org, patient)).toBe(true);
  });
  it('minimizes analytics and transaction data and rejects nested query injection', async () => {
    expect(analyticsPath('/dashboard/patients/111111111111111111111111?token=fixture#fragment')).toBe('/dashboard/patients/:id');
    expect(referrerOrigin('https://example.test/track/private?token=fixture')).toBe('https://example.test');
    expect(referrerOrigin('javascript:fixture')).toBe('');
    const event: any = scrubTelemetry({ type: 'transaction', transaction: 'GET /patients/111111111111111111111111?token=fixture',
      request: { cookies: { token: 'fixture' } }, user: { email: 'fixture@example.test' }, contexts: { private: { secret: 'fixture' } },
      spans: [{ span_id: '0123456789abcdef', trace_id: '0123456789abcdef0123456789abcdef', start_timestamp: 1, status: 'ok',
        op: 'db', description: 'private query', data: { patient: 'fixture' } }], tags: { private: 'fixture' } });
    expect(event.request).toBeUndefined();
    expect(event.contexts).toBeUndefined();
    expect(event.transaction).toBe('GET /patients/:id');
    expect(event.spans[0].data).toEqual({});
    expect(event.spans[0].description).toBe('db');
    const req: any = { body: JSON.parse('{"safe":{"name":"fixture","$where":"fixture","__proto__":{"polluted":true}}}') };
    await sanitizeMiddleware(req, {} as any);
    expect(req.body.safe.name).toBe('fixture');
    expect(Object.keys(req.body.safe)).toEqual(['name']);
    let nested: any = {};
    for (let i = 0; i < 34; i++) nested = { child: nested };
    await expect(sanitizeMiddleware({ body: nested } as any, {} as any)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('preserves quality counters while excluding foreign organization history', async () => {
    const org = new mongoose.Types.ObjectId(), foreign = new mongoose.Types.ObjectId(), id = new mongoose.Types.ObjectId();
    await LabOrder.create([{ organizationId: org, locationId: id, patientId: id, testId: id, status: 'result-uploaded', result: { isAbnormal: true } },
      { organizationId: org, locationId: id, patientId: id, testId: id, status: 'ordered' },
      { organizationId: foreign, locationId: id, patientId: id, testId: id, status: 'result-uploaded', result: { isAbnormal: true } }]);
    const score = { locationId: id, patientId: id, encounterId: id, algorithmId: 'NEWS2', algorithmVersion: '1', isComplete: true };
    await ObservationScore.create([{ ...score, organizationId: org, totalScore: 2, riskCategory: 'Low' },
      { ...score, organizationId: org, totalScore: 8, riskCategory: 'High' },
      { ...score, organizationId: foreign, totalScore: 20, riskCategory: 'High' }]);
    const metrics = await ClinicalSearchService.getQualityMetrics(org.toString());
    expect(metrics.diagnostics).toEqual({ totalOrders: 2, completedResults: 1, abnormalResults: 1, abnormalRatePercentage: 100 });
    expect(metrics.clinical).toEqual({ totalNews2Evaluations: 2, averageNews2Score: 5, highRiskEvaluationsCount: 1 });
    expect((await ClinicalSearchService.getQualityMetrics(new mongoose.Types.ObjectId().toString())).clinical.totalNews2Evaluations).toBe(0);
  });

  it('registers the canonical upload route and seals verified bytes away from the writable staging key', async () => {
    const org = await Organization.create({ name: 'Upload route fixture', city: 'Pune' });
    const user = await User.create({ name: 'Upload operator', role: 'root', email: 'upload-route@example.test' });
    const auth = await createAuthSession({ id: user.id, role: 'root', email: user.email!, organization_id: org.id });
    const created = await app.inject({ method: 'POST', url: '/api/uploads/intent', cookies: { access_token: auth.accessToken },
      payload: { originalFilename: 'fixture.png', contentType: 'image/png', contentClass: 'avatar', fileSizeBytes: png.length } });
    expect(created.statusCode).toBe(201);
    const data = created.json().data;
    vi.spyOn(s3Client, 'send').mockImplementation(async (command: any) => command.input.Body ? {} : { Body: Readable.from([png]), ContentLength: png.length } as any);
    const verified = await app.inject({ method: 'POST', url: '/api/uploads/verify', cookies: { access_token: auth.accessToken }, payload: { intentId: data.intentId } });
    expect(verified.statusCode).toBe(200);
    expect(verified.json().data.objectKey).not.toBe(data.objectKey);
    expect(verified.json().data.objectKey).toContain('/verified/');
    expect((await UploadIntent.findById(data.intentId))?.expiresAt).toBeUndefined();
  });

  it('keeps linked and unlinked patient search results scoped before joining identities', async () => {
    const org = await Organization.create({ name: 'Search fixture', city: 'Pune' });
    const foreign = await Organization.create({ name: 'Search foreign', city: 'Pune' });
    const operator = await User.create({ name: 'Search doctor', role: 'doctor', email: 'search-doctor@example.test' });
    await OrgMember.create({ userId: operator._id, organizationId: org._id, role: 'doctor', locationAccess: { mode: 'all', locationIds: [] } });
    const identity = await User.create({ name: 'Needle linked', role: 'patient', email: 'linked-needle@example.test' });
    await Patient.create([{ name: 'Existing tenant patient', userId: identity._id, organizationId: org._id },
      { name: 'Needle unlinked', organizationId: org._id }, { name: 'Needle foreign', organizationId: foreign._id }]);
    const auth = await createAuthSession({ id: operator.id, role: 'doctor', email: operator.email!, organization_id: org.id });
    const request = (search: string) => app.inject({ method: 'GET', url: '/api/patients?search=' + encodeURIComponent(search), cookies: { access_token: auth.accessToken } });
    const response = await request('Needle');
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toHaveLength(2);
    expect(response.headers['x-total-count']).toBe('2');
    expect(response.json().data.some((p: any) => p.name === 'Needle foreign')).toBe(false);
    expect((await request('[Needle')).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/admin/operations/profiling' })).statusCode).toBe(401);
  });
  it('bounds both declared storage length and chunked storage reads, and checks MIME', async () => {
    const stream = Readable.from([Buffer.alloc(4), Buffer.alloc(4)]);
    const send = vi.spyOn(s3Client, 'send').mockResolvedValue({ Body: stream } as never);
    await expect(getObjectBuffer('fixture', 6)).rejects.toThrow('UPLOAD_TOO_LARGE');
    expect(stream.destroyed).toBe(true);
    send.mockResolvedValue({ ContentLength: 100, Body: Readable.from([]) } as never);
    await expect(getObjectBuffer('fixture', 6)).rejects.toThrow('UPLOAD_TOO_LARGE');
    expect(() => validateUploadBytes(png, 'application/pdf', 100)).toThrow('signature');
    expect(validateUploadBytes(png, 'image/png', 100)).toBe('image/png');
    send.mockResolvedValue({} as never);
    const key = await storeVerifiedObject(png, 'image/png', '111111111111111111111111');
    expect(key).toMatch(/\/verified\//);
    expect((send.mock.calls.at(-1)![0] as any).input.Body).toBe(png);
    const signed = await generatePresignedUrl('fixture.png', 'image/png', '111111111111111111111111', 100, png.length);
    expect(new URL(signed.uploadUrl).searchParams.get('X-Amz-SignedHeaders')).toContain('content-length');
  });

  it('uses verified patient-bound metadata once and denies another patient/tenant', async () => {
    const org = await Organization.create({ name: 'File fixture', city: 'Pune' });
    const root = await User.create({ name: 'File operator', role: 'root', email: 'file-operator@example.test' });
    const auth = await createAuthSession({ id: root.id, role: 'root', email: root.email!, organization_id: org.id });
    const patient = await Patient.create({ name: 'File patient', organizationId: org._id });
    const other = await Patient.create({ name: 'Other file patient', organizationId: org._id });
    const intent = await UploadIntent.create({ organizationId: org._id, userId: root._id, patientId: patient._id,
      objectKey: 'tenants/' + org.id + '/verified/fixture.pdf', originalFileName: 'fixture.pdf',
      permittedMimeTypes: ['application/pdf'], maxSizeBytes: 1000, status: 'completed', actualMimeType: 'application/pdf',
      actualSizeBytes: 100, magicBytesVerified: true, malwareClean: true });
    const register = (patientId: string) => app.inject({ method: 'POST', url: '/api/documents/upload',
      cookies: { access_token: auth.accessToken }, payload: { patientId, uploadIntentId: intent.id, fileUrl: 'http://127.0.0.1/private', fileName: 'forged', mimeType: 'text/html' } });
    expect((await register(other.id)).statusCode).toBe(409);
    const response = await register(patient.id);
    expect(response.statusCode).toBe(201);
    expect(response.json().data.fileUrl).toBe(intent.objectKey);
    expect(response.json().data.mimeType).toBe('application/pdf');
    expect((await register(patient.id)).statusCode).toBe(409);
    expect(await DocumentUpload.countDocuments({ patientId: patient._id })).toBe(1);
    const foreign = await Organization.create({ name: 'Foreign tenant', city: 'Pune' });
    const staff = await User.create({ name: 'Foreign doctor', role: 'doctor', email: 'foreign-file@example.test' });
    const session = await createAuthSession({ id: staff.id, role: 'doctor', email: staff.email!, organization_id: foreign.id });
    expect((await app.inject({ method: 'GET', url: '/api/patients/' + patient.id + '/search', cookies: { access_token: session.accessToken } })).statusCode).toBe(404);
  });

  it('closes revoked clinical sockets and rejects a foreign browser origin', async () => {
    const org = await Organization.create({ name: 'Socket fixture', city: 'Pune' });
    const location = await Location.create({ name: 'Socket clinic', organizationId: org._id, city: 'Pune' });
    const user = await User.create({ name: 'Socket doctor', role: 'doctor', email: 'socket-fixture@example.test' });
    await OrgMember.create({ organizationId: org._id, userId: user._id, role: 'doctor', locationAccess: { mode: 'all', locationIds: [] } });
    const auth = await createAuthSession({ id: user.id, role: 'doctor', email: user.email!, organization_id: org.id });
    const req = { cookies: { access_token: auth.accessToken }, headers: {}, query: { locationId: location.id } } as any;
    expect(await resolveWebSocketAuth({ ...req, headers: { origin: 'https://foreign.example.test' } })).toBeNull();
    const socket = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn(), ping: vi.fn(), close: vi.fn() });
    socket.close.mockImplementation(() => { socket.readyState = 3; socket.emit('close'); });
    try {
      await handleClinicalWebSocket(socket as any, req);
      sendToLocationClinicalLocally(location.id, { type: 'LAB_RESULTS_READY', data: { fixture: true } });
      await vi.waitFor(() => expect(socket.send).toHaveBeenCalledTimes(2));
      await revokeUserSessions(user.id);
      sendToLocationClinicalLocally(location.id, { type: 'LAB_RESULTS_READY', data: { forbidden: true } });
      expect(socket.close).toHaveBeenCalled();
      expect(socket.send).toHaveBeenCalledTimes(2);
    } finally { socket.close(); }
  });

  it('does not trust forwarded hosts as production CSRF authority or CSV formulas', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { csrfProtection } = await import('../middleware/csrf.ts');
    const reply = { code: vi.fn().mockReturnThis(), send: vi.fn() } as any;
    await csrfProtection({ method: 'POST', url: '/api/auth/logout', cookies: { access_token: 'fixture' },
      headers: { origin: 'https://attacker.example.test', 'x-forwarded-host': 'attacker.example.test' } } as any, reply);
    expect(reply.code).toHaveBeenCalledWith(403);
    expect(escapeCsv('=HYPERLINK("https://foreign.example", "Click")')).toMatch(/^"'/);
  });
});
