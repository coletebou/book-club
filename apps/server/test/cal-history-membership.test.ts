import { expect, it } from 'vitest';
import { conversationById, insertMessage } from '../src/cal/store';
import { createBook } from '../src/repos/books';
import { allowCal, closeApp, joinClub, makeTestApp, setupOwner } from './helpers';

it('requires current membership to read the owner’s saved Cal citations', async () => {
  const app = await makeTestApp({ CAL_TEST_FAKE_MODEL: 'true' });
  try {
    const { club, owner } = await setupOwner(app);
    const reader = await joinClub(app, club, 'Reader');
    await allowCal(reader);
    const { user } = await reader.json<{ user: { id: string } }>(reader.get('/api/me'), 200);
    const book = createBook(app.ctx.db, { clubId: club.id, title: 'A private book', author: 'Author', createdBy: user.id });
    const thread = await reader.json<{ id: string }>(reader.post(`/api/clubs/${club.id}/cal/conversations`, { bookId: book.id }), 201);
    insertMessage(app.ctx.db, {
      conversationId: thread.id,
      role: 'assistant',
      content: [{ type: 'citation', chunkId: 'fixture', bookId: book.id, bookTitle: book.title, chapterTitle: 'Chapter 1', t: 0.1, quote: 'A tiny blue door.' }],
      wholeSeries: false,
    });
    const history = `/api/cal/conversations/${thread.id}`;
    const before = await reader.get(history);
    expect(before.statusCode).toBe(200);
    expect(before.body).toContain('A tiny blue door.');
    expect((await owner.get(history)).statusCode).toBe(404);

    expect((await owner.delete(`/api/clubs/${club.id}/members/${user.id}`)).statusCode).toBe(204);
    expect((await reader.get('/api/me')).statusCode).toBe(200);
    const after = await reader.get(history);
    expect(after.statusCode).toBe(404);
    expect(after.body).not.toContain('A tiny blue door.');
    expect(before.headers['cache-control']).toBe('private, no-store');
  } finally {
    await closeApp(app);
  }
});

it('requires current membership to share an owned Cal conversation', async () => {
  const app = await makeTestApp({ CAL_TEST_FAKE_MODEL: 'true' });
  try {
    const { club, owner } = await setupOwner(app);
    const reader = await joinClub(app, club, 'Reader');
    await allowCal(reader);
    const { user } = await reader.json<{ user: { id: string } }>(reader.get('/api/me'), 200);
    const thread = await reader.json<{ id: string }>(reader.post(`/api/clubs/${club.id}/cal/conversations`, { title: 'Club plans' }), 201);
    const history = `/api/cal/conversations/${thread.id}`;

    expect((await owner.patch(history, { shared: true })).statusCode).toBe(404);
    expect((await reader.patch(history, { shared: true })).statusCode).toBe(200);
    expect((await reader.get(history)).json()).toMatchObject({ shared: true });

    expect((await owner.delete(`/api/clubs/${club.id}/members/${user.id}`)).statusCode).toBe(204);
    expect((await reader.get('/api/me')).statusCode).toBe(200);
    expect((await reader.patch(history, { shared: false })).statusCode).toBe(200);
    const refused = await reader.patch(history, { title: 'Unexpected title', shared: true });
    expect(refused.statusCode).toBe(404);
    expect(conversationById(app.ctx.db, thread.id)).toMatchObject({ title: 'Club plans', shared_to_club: 0 });

    expect((await reader.patch(history, { title: 'My saved title' })).statusCode).toBe(200);
    expect(conversationById(app.ctx.db, thread.id)?.title).toBe('My saved title');
    expect((await reader.delete(history)).statusCode).toBe(204);
    expect(conversationById(app.ctx.db, thread.id)).toBeUndefined();
  } finally {
    await closeApp(app);
  }
});
