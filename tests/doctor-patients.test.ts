import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

const app = createApp();

describe('doctor patients routes', () => {
  it('require a signed-in user', async () => {
    const list = await request(app).get('/api/v1/doctors/me/patients');
    expect(list.status).toBe(401);
    const chart = await request(app).get('/api/v1/doctors/me/patients/2b1e3f4a-1c2d-4e5f-8a9b-0c1d2e3f4a5b');
    expect(chart.status).toBe(401);
  });

  it('are not swallowed by the public /doctors/:id route', async () => {
    // "me" is not a uuid: if /doctors/:id caught it, this would be a 400 VALIDATION_ERROR.
    const res = await request(app).get('/api/v1/doctors/me/patients');
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });
});
