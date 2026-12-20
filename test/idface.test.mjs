// Testes das funcoes puras do coletor iDFace (sem banco e sem equipamento).
// As linhas reais vieram do iDFace 6.26.4 e do AFD 671 do RHiD (05/11/2026).
import assert from 'node:assert/strict';
import {
  parseAfdIdface, parseAccessLogs, parseUsuarios, montarComando, processarResultado,
  parseImageInfo, parseUserImages, sanitizarRespostaAuditoria,
  enfileirarCicloSync, agendarSyncAutomatica, criarDispositivo, excluirDispositivo,
  atualizarDispositivo,
} from '../idface.js';

const afd595 = [
  '0000000001100000000000000000000000000ControliD',
  '00000000130511202610200701756811724A72',
  '00000000230511202610270701756811724D72',
  '00000000530511202611590026134494240FB6',
  '9999999990000000000000000060000000000000000000000000009',
].join('\r\n');

const afd671 = [
  '00000000132026-11-05T10:20:00-0400070175681172ADB4',
  '00000000532026-11-05T11:59:00-0400002613449424D5FC',
].join('\r\n');

const afdRhId671Tipo7 = [
  '00000005172026-11-05T11:59:00-04000193736130652026-11-05T12:59:00-030004069bc375f5e4e71ed3b1fbb4c0f51651a21e4b96197d5f8430086c1eebd295d12',
].join('\r\n');

console.log('1) AFD 595: documento = users.id, ignora header/trailer');
{
  const m = parseAfdIdface(afd595);
  assert.equal(m.length, 3);
  assert.equal(m[0].documento, '70175681172');
  assert.equal(m[0].tipoRegistro, '3');
  assert.equal(m[0].dataHora.getFullYear(), 2026);
  assert.equal(m[0].dataHora.getHours(), 10);
  assert.equal(m[2].documento, '02613449424');
  assert.ok(afd595.includes('999999999'));
}

console.log('2) AFD 671: documento com zero a esquerda e fuso');
{
  const m = parseAfdIdface(afd671);
  assert.equal(m.length, 2);
  assert.equal(m[0].documento, '70175681172');
  assert.equal(m[1].documento, '02613449424');
  assert.equal(m[1].fuso, '-0400');
  assert.equal(m[1].dataHora.getUTCHours(), 15); // 11:59 -0400 = 15:59 UTC
}

console.log('3) AFD 671 tipo 7 (REP-P): CPF + hash + fuso da marcacao');
{
  const m = parseAfdIdface(afdRhId671Tipo7);
  assert.equal(m.length, 1);
  assert.equal(m[0].tipoRegistro, '7');
  assert.equal(m[0].documento, '19373613065');
  assert.equal(m[0].fuso, '-0400');
  assert.equal(m[0].sha256.length, 64);
}

console.log('4) access_logs: epoch -> Date e user_id -> deviceUserId');
{
  const m = parseAccessLogs({
    access_logs: [
      { id: 1, time: 1793874026, user_id: 70175681172, event: 7 },
      { id: 2, time: 1793874471, user_id: 0, event: 3 },
    ],
  });
  assert.equal(m.length, 2);
  assert.equal(m[0].deviceUserId, 70175681172);
  assert.equal(m[0].origem, 'access_logs');
  assert.ok(m[0].dataHora instanceof Date);
  assert.ok(m[0].dataHora.getTime() > 0);
}

console.log('5) users + c_users: CPF vem da tabela customizada');
{
  const u = parseUsuarios(
    { users: [{ id: 70175681172, registration: '02613449424', name: 'ANTONIO TESTE' }] },
    { c_users: [{ user_id: 70175681172, cpf: '19373613065' }] }
  );
  assert.equal(u.length, 1);
  assert.equal(u[0].registration, '02613449424');
  assert.equal(u[0].cpf, '19373613065');
  assert.equal(u[0].nome, 'ANTONIO TESTE');
}

console.log('6) comando: mode=671 vai em queryString, nunca no endpoint');
{
  const cmd = montarComando({
    verb: 'POST', endpoint: 'export_afd', body: '{}',
    query_string: 'mode=671', content_type: 'application/json',
  });
  assert.equal(cmd.endpoint, 'export_afd');
  assert.equal(cmd.queryString, 'mode=671');
  assert.deepEqual(cmd.body, {});
}

console.log('7) /result de export_afd: grava marcacoes e salva o arquivo bruto');
{
  const chamadas = [];
  const pool = {
    query: async (sql, params) => { chamadas.push({ sql, params }); return [{ insertId: 1 }]; },
  };
  let salvo = null;
  const resumo = await processarResultado(pool, {
    schema: 'tenant_0001',
    dispositivo: { id: 9, portaria: '671', serial: '0M0200/02506F' },
    comando: { endpoint: 'export_afd', body: '{}', query_string: 'mode=671' },
    endpoint: 'export_afd',
    response: afd671,
    salvarArquivo: async (dados) => { salvo = dados; return { id: 1 }; },
  });
  assert.equal(resumo.marcacoes, 2);
  assert.equal(resumo.arquivo.id, 1);
  assert.ok(salvo.texto.includes('0000000013'));
  assert.equal(salvo.formato, '671');
  assert.ok(chamadas.some((c) => /INSERT INTO idface_marcacoes/.test(c.sql)));
}

console.log('8) /result de load_objects access_logs e users+c_users');
{
  const pool = { query: async () => [{ insertId: 1 }] };
  const logs = await processarResultado(pool, {
    schema: 'tenant_0001',
    dispositivo: { id: 9, portaria: '671' },
    comando: { endpoint: 'load_objects', body: '{"object":"access_logs"}' },
    endpoint: 'load_objects',
    response: { access_logs: [{ id: 1, time: 1793874026, user_id: 70175681172 }] },
  });
  assert.equal(logs.marcacoes, 1);

  const users = await processarResultado(pool, {
    schema: 'tenant_0001',
    dispositivo: { id: 9, portaria: '671' },
    comando: { endpoint: 'load_objects', body: '{"object":"users"}' },
    endpoint: 'load_objects',
    response: { users: [{ id: 70175681172, registration: '02613449424', name: 'ANTONIO' }] },
  });
  assert.equal(users.usuarios, 1);
}

console.log('9) users: metadados da face (image_timestamp) e acesso');
{
  const u = parseUsuarios({
    users: [{
      id: 70175681172, registration: '02613449424', name: 'ANTONIO',
      image_timestamp: 1793888404, last_access: 1793875500, user_type_id: 0,
    }],
  });
  assert.equal(u[0].imageTimestamp, 1793888404);
  assert.equal(u[0].lastAccess, 1793875500);
}

console.log('10) user_list_images e user_get_image_list (foto/face)');
{
  const info = parseImageInfo({
    image_info: [{ user_id: 1, timestamp: 500 }, { user_id: 2, timestamp: 600 }],
  });
  assert.equal(info.length, 2);
  assert.equal(info[1].deviceUserId, 2);

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]);
  const fotos = parseUserImages({
    user_images: [
      { id: 2, timestamp: 600, image: jpeg.toString('base64') },
      { id: 3, error: { code: 1, message: 'User does not exist' } },
    ],
  });
  assert.equal(fotos.length, 1);
  assert.equal(fotos[0].deviceUserId, 2);
  assert.equal(fotos[0].mime, 'image/jpeg');
  assert.equal(fotos[0].tamanho, jpeg.length);
  assert.equal(fotos[0].sha256.length, 64);
}

console.log('11) /result de user_list_images enfileira fotos so de quem mudou');
{
  const inseridos = [];
  let seq = 0;
  const pool = {
    query: async (sql, params = []) => {
      if (/SELECT device_user_id, foto_timestamp/.test(sql)) {
        return [[
          { device_user_id: 1, foto_timestamp: 500, image_timestamp: 500, tem_foto: 1 },
          { device_user_id: 2, foto_timestamp: null, image_timestamp: 0, tem_foto: 0 },
        ]];
      }
      if (/INSERT INTO idface_comandos/.test(sql)) {
        const id = ++seq;
        inseridos.push({ id, sql, params });
        return [{ insertId: id }];
      }
      if (/SELECT \* FROM idface_comandos WHERE id = \?/.test(sql)) {
        const achado = inseridos.find((x) => x.id === Number(params[0]));
        return [achado ? {
          id: achado.id, endpoint: 'user_get_image_list', body: achado.params[3],
        } : {}];
      }
      if (/SELECT COUNT|SHOW TABLES/.test(sql)) return [[{ n: 0 }]];
      return [{ insertId: 1 }];
    },
  };
  const r = await processarResultado(pool, {
    schema: 'tenant_0001',
    dispositivo: { id: 9, portaria: '671' },
    comando: { endpoint: 'user_list_images', body: '{}', query_string: 'get_timestamp=1' },
    endpoint: 'user_list_images',
    response: {
      image_info: [
        { user_id: 1, timestamp: 500 },
        { user_id: 2, timestamp: 600 },
        { user_id: 3, timestamp: 700 },
      ],
    },
  });
  assert.equal(r.fotos_enfileiradas, 1);
  assert.equal(inseridos.length, 1);
  assert.deepEqual(JSON.parse(inseridos[0].params[3]).user_ids, [2, 3]);
}

console.log('12) /result de user_get_image_list grava a foto base64');
{
  const inserts = [];
  const pool = {
    query: async (sql, params = []) => {
      if (/INSERT INTO idface_usuarios/.test(sql)) { inserts.push(params); return [{ insertId: 1 }]; }
      return [{ insertId: 1 }];
    },
  };
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const r = await processarResultado(pool, {
    schema: 'tenant_0001',
    dispositivo: { id: 9, portaria: '671' },
    comando: { endpoint: 'user_get_image_list', body: '{"user_ids":[2]}' },
    endpoint: 'user_get_image_list',
    response: {
      user_images: [{ id: 2, timestamp: 600, image: jpeg.toString('base64') }],
    },
  });
  assert.equal(r.fotos, 1);
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0][1], 2);
  assert.equal(inserts[0][2], jpeg.toString('base64'));
  assert.equal(inserts[0][3], 'image/jpeg');
}

console.log('13) auditoria nao duplica base64 das fotos');
{
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9]);
  const texto = sanitizarRespostaAuditoria('user_get_image_list', JSON.stringify({
    user_images: [{ id: 2, timestamp: 600, image: jpeg.toString('base64') }],
  }));
  assert.ok(texto.includes('base64 omitido'));
  assert.ok(!texto.includes(jpeg.toString('base64')));
  assert.ok(texto.includes('"id":2'));
}

console.log('14) ciclo automatico: ordem e AFD incremental por NSR');
{
  const comandos = [];
  let seq = 0;
  const pool = {
    query: async (sql, params = []) => {
      if (/INSERT INTO idface_comandos/.test(sql)) {
        const id = ++seq;
        comandos.push({ id, endpoint: params[2], body: params[3], query: params[4] });
        return [{ insertId: id }];
      }
      if (/SELECT id, verb, endpoint, body/.test(sql)) {
        return [comandos.slice().reverse().map((c) => ({
          id: c.id, verb: 'POST', endpoint: c.endpoint, body: c.body,
          query_string: c.query, status: 'pendente',
        }))];
      }
      if (/SELECT \* FROM idface_comandos WHERE id = \?/.test(sql)) {
        const c = comandos.find((x) => x.id === Number(params[0]));
        return [[{
          id: c.id, verb: 'POST', endpoint: c.endpoint, body: c.body,
          query_string: c.query, status: 'pendente',
        }]];
      }
      if (/SELECT MAX\(nsr\)/.test(sql)) return [[{ nsr: 10 }]];
      if (/SELECT COUNT\(\*\) AS n FROM idface_comandos/.test(sql)) return [[{ n: 0 }]];
      if (/SELECT \(ultima_sync IS NULL/.test(sql)) return [[{ due: 1 }]];
      return [{ insertId: 1 }];
    },
  };
  const disp = {
    id: 9, portaria: '671', sync_auto: 1, serial: '0M0200/02506F',
    device_id: '4408801109364847', idcloud_code: '64484912', firmware: '6.26.4',
  };
  const lista = await enfileirarCicloSync(pool, disp);
  assert.deepEqual(lista.map((c) => c.endpoint),
    ['load_objects', 'load_objects', 'user_list_images', 'export_afd']);
  const afd = comandos.find((c) => c.endpoint === 'export_afd');
  assert.equal(afd.query, 'mode=671');
  assert.deepEqual(JSON.parse(afd.body), { initial_nsr: 11 });

  const auto = await agendarSyncAutomatica(pool, disp);
  assert.ok(Array.isArray(auto));
}

console.log('15) cadastro de iDFace exige serial/deviceId e gera token de 48 chars');
{
  let inserido = null;
  const pool = {
    query: async (sql, params = []) => {
      if (/SELECT \* FROM idface_dispositivos\s+WHERE ativo = 1/.test(sql)) return [[]];
      if (/INSERT INTO idface_dispositivos/.test(sql)) {
        inserido = {
          token: params[0], device_id: params[1], serial: params[2],
          idcloud_code: params[3], nome: params[4], id_Empregador: params[5],
          portaria: params[7],
        };
        return [{ insertId: 7 }];
      }
      if (/SELECT \* FROM idface_dispositivos WHERE id = \?/.test(sql)) {
        return [[{ id: 7, ...inserido }]];
      }
      return [{ insertId: 1 }];
    },
  };
  await assert.rejects(() => criarDispositivo(pool, { serial: '', deviceId: '123' }), /numero de serie/i);
  await assert.rejects(() => criarDispositivo(pool, { serial: '0M0610/004FC8', deviceId: '' }), /device ID/i);
  const d = await criarDispositivo(pool, {
    nome: 'iDFace Teste', serial: '0M0610/004FC8', deviceId: '4409423879491528',
    portaria: '671', idcloudCode: '73075630',
  });
  assert.equal(d.token.length, 48);
  assert.equal(d.device_id, '4409423879491528');
  assert.equal(d.idcloud_code, '73075630');
  assert.equal(d.portaria, '671');
}

console.log('16) excluirDispositivo apaga todas as tabelas vinculadas');
{
  const deletes = [];
  const pool = {
    query: async (sql, params = []) => {
      if (/^SELECT \* FROM idface_dispositivos WHERE id = \?/.test(sql.trim())) {
        return [[{ id: Number(params[0]), nome: 'iDFace Teste' }]];
      }
      if (/^DELETE FROM /.test(sql.trim())) {
        deletes.push(sql.match(/DELETE FROM (\w+)/)[1]);
        return [{ affectedRows: 2 }];
      }
      return [{ affectedRows: 1 }];
    },
  };
  const r = await excluirDispositivo(pool, 9);
  assert.equal(r.ok, true);
  assert.ok(deletes.includes('idface_marcacoes'));
  assert.ok(deletes.includes('idface_usuarios'));
  assert.ok(deletes.includes('idface_dispositivos'));
  assert.equal(r.removidos.idface_marcacoes, 2);
}

console.log('17) atualizarDispositivo salva o id_Empregador do iDFace');
{
  let updateSql = null, updateParams = null;
  const pool = {
    query: async (sql, params = []) => {
      if (/^SELECT \* FROM idface_dispositivos WHERE id = \?/.test(sql.trim())) {
        return [[{ id: 2, nome: 'iDFace', id_Empregador: params[0] === 2 ? 5 : null }]];
      }
      if (/^UPDATE idface_dispositivos SET/.test(sql.trim())) {
        updateSql = sql; updateParams = params; return [{ affectedRows: 1 }];
      }
      return [[]];
    },
  };
  const d = await atualizarDispositivo(pool, 2, { id_Empregador: 5 });
  assert.match(updateSql, /id_Empregador = \?/);
  assert.deepEqual(updateParams, [5, 2]);
  assert.equal(d.id_Empregador, 5);
}

console.log('\nRESULTADO: TODOS OS TESTES DO IDFACE PASSARAM');
