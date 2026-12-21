// Testes das funcoes de integracao (sem banco e sem HTTP).
process.env.JWT_SECRET = process.env.JWT_SECRET || 'teste-integracao-segredo-32-caracteres-ok';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
const integracao = await import('../integracao.js');

console.log('1) slug da integracao e token JWT de curta duracao');
{
  assert.equal(integracao.slugValido('Multicom Ponto'), 'multicom_ponto');
  const token = integracao.emitirToken({ id: 7, slug: 'multicom_ponto' });
  const payload = jwt.verify(token, process.env.JWT_SECRET, { issuer: 'izcloud-integracao' });
  assert.equal(payload.tipo, 'integracao');
  assert.equal(payload.id_integracao, 7);
  assert.equal(payload.slug, 'multicom_ponto');
}

console.log('2) upsertEmpregador grava origem_sistema/id_integracao/external_id');
{
  let insert = null;
  const pool = {
    query: async (sql, params = []) => {
      if (/^SELECT id_Empregador FROM empregadores WHERE id_integracao/.test(sql.trim())) return [[]];
      if (/^SELECT id_Empregador FROM empregadores\s+WHERE CNPJ_CPF/.test(sql.trim())) return [[]];
      if (/^INSERT INTO empregadores/.test(sql.trim())) { insert = params; return [{ insertId: 42 }]; }
      return [{ insertId: 1 }];
    },
  };
  const r = await integracao.upsertEmpregador(pool, { id: 7, slug: 'multicom_ponto' }, 'emp-1', {
    nome: 'Empresa Teste', cnpj: '12345678000199', cei: '123', local: 'Sede',
    responsavel_cpf: '12345678901',
  });
  assert.equal(r.criado, true);
  assert.equal(r.id_Empregador, 42);
  assert.equal(insert[6], 'multicom_ponto');
  assert.equal(insert[7], 7);
  assert.equal(insert[8], 'emp-1');
}

console.log('3) upsertFuncionario grava PIS/CPF, empregador e origem');
{
  let insert = null;
  const pool = {
    query: async (sql, params = []) => {
      if (/^SELECT id_Empregador FROM empregadores WHERE id_integracao/.test(sql.trim())) {
        return [[{ id_Empregador: 42 }]];
      }
      if (/^SELECT id_pessoa FROM pessoas WHERE id_integracao/.test(sql.trim())) return [[]];
      if (/^SELECT id_pessoa FROM pessoas\s+WHERE \(\(/.test(sql.trim())) return [[]];
      if (/^INSERT INTO pessoas/.test(sql.trim())) { insert = params; return [{ insertId: 99 }]; }
      return [{ insertId: 1 }];
    },
  };
  const r = await integracao.upsertFuncionario(pool, { id: 7, slug: 'multicom_ponto' }, 'func-1', {
    nome: 'Joao Silva', cpf: '12345678901', pis: '12345678901',
    external_empregador_id: 'emp-1', matricula: 5,
  });
  assert.equal(r.criado, true);
  assert.equal(r.id_pessoa, 99);
  assert.equal(r.id_Empregador, 42);
  assert.equal(insert[0], '12345678901'); // PIS
  assert.equal(insert[1], '12345678901'); // CPF
  assert.equal(insert[6], 42);            // id_Empregador
  assert.equal(insert[7], 'multicom_ponto');
  assert.equal(insert[8], 7);
  assert.equal(insert[9], 'func-1');
}

console.log('4) upsertRep grava id_Equipamento, serial e origem');
{
  let insert = null;
  const pool = {
    query: async (sql, params = []) => {
      if (/^SELECT id_Equipamento FROM equipamentos WHERE id_integracao/.test(sql.trim())) return [[]];
      if (/^SELECT id_Equipamento, id_integracao, external_id FROM equipamentos/.test(sql.trim())) return [[]];
      if (/^INSERT INTO equipamentos/.test(sql.trim())) { insert = params; return [{ insertId: 1 }]; }
      return [{ insertId: 1 }];
    },
  };
  const r = await integracao.upsertRep(pool, { id: 7, slug: 'multicom_ponto' }, 'rep-1', {
    serial: '00014003750029470', nome: 'REP Portaria', rep_type: '1510',
  });
  assert.equal(r.criado, true);
  assert.equal(r.id_Equipamento, 14003750029470);
  assert.equal(insert[0], 14003750029470);
  assert.equal(insert[1], '00014003750029470');
  assert.equal(insert[10], 'multicom_ponto');
  assert.equal(insert[11], 7);
  assert.equal(insert[12], 'rep-1');
}

console.log('\nRESULTADO: TODOS OS TESTES DE INTEGRACAO PASSARAM');
