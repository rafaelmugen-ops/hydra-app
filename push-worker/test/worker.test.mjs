import assert from 'node:assert/strict';
import test from 'node:test';
import { agoraSP, montarNotificacao, trecho } from '../src/worker.js';

test('evento avisa todos com data/hora', () => {
  const n = montarNotificacao('evento', { titulo: 'Treino TO', quando: '30/12, 21:00', eventId: 'e1' });
  assert.match(n.texto, /Treino TO — 30\/12, 21:00/);
  assert.equal(n.data.eventId, 'e1');
});
test('curtida e comentário abrem no post/comentário', () => {
  assert.match(montarNotificacao('curtida_post', { actorNick: 'Pomba', postId: 'p1' }).url, /\?post=p1$/);
  const c = montarNotificacao('comentario', { actorNick: 'Pomba', postId: 'p1', commentId: 'c1', trecho: 'boa!' });
  assert.match(c.texto, /Pomba comentou seu post/);
  assert.match(c.url, /comment=c1$/);
  const r = montarNotificacao('comentario', { actorNick: 'Pomba', postId: 'p1', commentId: 'c2', ehResposta: true });
  assert.match(r.texto, /Pomba respondeu seu comentário/);
});
test('@todos avisa todos e abre no post/comentário', () => {
  const p = montarNotificacao('mencao_todos_post', { actorNick: 'Sazon', postId: 'p1', trecho: 'treino hoje' });
  assert.match(p.texto, /Sazon marcou todos num post/);
  assert.match(p.url, /\?post=p1$/);
  const c = montarNotificacao('mencao_todos_comentario', { actorNick: 'Sazon', postId: 'p1', commentId: 'c1' });
  assert.match(c.texto, /marcou todos num comentário/);
  assert.match(c.url, /comment=c1$/);
});
test('reset de SC cita 150 até 200', () => {
  assert.match(montarNotificacao('reset_sc', {}).texto, /150 SC base, até 200/);
});
test('trecho corta e agoraSP usa São Paulo', () => {
  assert.equal(trecho('a'.repeat(100)).length, 80);
  // 2026-12-30T11:00Z = 08:00 em São Paulo (UTC-3).
  assert.deepEqual(agoraSP(new Date('2026-12-30T11:00:00Z')), { dia: '2026-12-30', hora: 8 });
});
