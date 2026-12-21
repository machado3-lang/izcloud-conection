// integracao.js - API de integracao server-to-server (Multicom Ponto, etc.)
//
// O sistema de pontos nao usa login/senha do cliente nem a chave admin do
// iZCloud. Ele recebe um client_id + client_secret, troca por um JWT curto em
// /api/integracoes/v1/token e opera somente nos tenants provisionados para ele.
//
// Cada registro criado pela integracao fica marcado com origem_sistema,
// id_integracao e external_id (id do registro no sistema de origem).
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { getCorePool, getTenantPool, criarEmpresa } from './core.js';
import { IdCloudClient } from './idcloud.js';
import { criarDispositivo, atualizarDispositivo, novoToken, listarDispositivos } from './idface.js';
import { extrairDocumento } from './afd.js';

const JWT_SECRET = process.env.JWT_SECRET || '';
const JWT_ISS = 'izcloud-integracao';
const JWT_TTL = process.env.INTEGRACAO_JWT_TTL || '2h';

function bitOn(v) {
  if (Buffer.isBuffer(v)) return v[0] === 1 || v.toString() === '1';
  if (typeof v === 'boolean') return v;
  return Number(v) === 1 || String(v) === '1' || /^true$/i.test(String(v));
}

function normalizarSlug(v) {
  return String(v || '').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '').slice(0, 40);
}

function hashSecret(secret) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(secret), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifySecret(secret, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const h = crypto.scryptSync(String(secret), salt, 64).toString('hex');
  if (h.length !== hash.length) return false;
  return crypto.timingSafeEqual(Buffer.from(h), Buffer.from(hash));
}

function digits(v) {
  return String(v == null ? '' : v).replace(/\D/g, '');
}

export function slugValido(v) {
  return normalizarSlug(v);
}

// ---------- Administracao das integracoes (painel admin) ----------

export async function criarIntegracao({ slug, nome, escopos = '*', webhook_url = null } = {}) {
  const s = normalizarSlug(slug);
  if (!s) throw new Error('Informe o slug da integracao (ex.: multicom_ponto)');
  const core = getCorePool();
  const [ex] = await core.query('SELECT id FROM integracoes WHERE slug = ?', [s]);
  if (ex.length) throw new Error('Ja existe integracao com o slug ' + s);
  const esc = Array.isArray(escopos) ? escopos.join(',') : String(escopos || '*');
  const [r] = await core.query(
    `INSERT INTO integracoes (slug, nome, escopos, webhook_url, ativo, criado_em)
     VALUES (?, ?, ?, ?, 1, NOW())`,
    [s, nome || s, esc, webhook_url || null]
  );
  const idIntegracao = Number(r.insertId);
  const clientId = `int_${s.slice(0, 14)}_${crypto.randomBytes(8).toString('hex')}`;
  const clientSecret = crypto.randomBytes(36).toString('hex');
  await core.query(
    `INSERT INTO integracao_credenciais (id_integracao, client_id, secret_hash, ativo, criado_em)
     VALUES (?, ?, ?, 1, NOW())`,
    [idIntegracao, clientId, hashSecret(clientSecret)]
  );
  return {
    id: idIntegracao, slug: s, nome: nome || s, escopos: esc, webhook_url: webhook_url || null,
    ativo: 1, client_id: clientId, client_secret: clientSecret,
  };
}

export async function listarIntegracoes() {
  const core = getCorePool();
  const [rows] = await core.query(
    `SELECT i.id, i.slug, i.nome, i.escopos, i.webhook_url, i.ativo, i.criado_em,
            (SELECT COUNT(*) FROM integracao_tenants t
              WHERE t.id_integracao = i.id AND t.ativo = 1) AS tenants,
            (SELECT COUNT(*) FROM integracao_credenciais c
              WHERE c.id_integracao = i.id AND c.ativo = 1) AS credenciais
       FROM integracoes i ORDER BY i.id`
  );
  return rows.map((r) => ({ ...r, ativo: bitOn(r.ativo) ? 1 : 0, tenants: Number(r.tenants) || 0,
    credenciais: Number(r.credenciais) || 0 }));
}

export async function listarTenantsIntegracao(idIntegracao) {
  const core = getCorePool();
  const [rows] = await core.query(
    `SELECT t.id, t.id_integracao, t.id_cliente, t.schema_name, t.external_tenant_id,
            t.nome, t.ativo, t.criado_em, t.atualizado_em,
            c.razao_social, c.nome_empresa, c.cnpj, c.origem_sistema
       FROM integracao_tenants t
       LEFT JOIN clientes c ON c.id_cliente = t.id_cliente
      WHERE t.id_integracao = ? ORDER BY t.id DESC`, [Number(idIntegracao)]
  );
  return rows.map((r) => ({ ...r, ativo: bitOn(r.ativo) ? 1 : 0 }));
}

export async function rotacionarCredencial(idIntegracao) {
  const core = getCorePool();
  const [rows] = await core.query('SELECT id, slug FROM integracoes WHERE id = ?', [Number(idIntegracao)]);
  if (!rows.length) throw new Error('Integracao nao encontrada');
  await core.query('UPDATE integracao_credenciais SET ativo = 0 WHERE id_integracao = ?', [Number(idIntegracao)]);
  const clientId = `int_${String(rows[0].slug).slice(0, 14)}_${crypto.randomBytes(8).toString('hex')}`;
  const clientSecret = crypto.randomBytes(36).toString('hex');
  await core.query(
    `INSERT INTO integracao_credenciais (id_integracao, client_id, secret_hash, ativo, criado_em)
     VALUES (?, ?, ?, 1, NOW())`,
    [Number(idIntegracao), clientId, hashSecret(clientSecret)]
  );
  return { id_integracao: Number(idIntegracao), client_id: clientId, client_secret: clientSecret };
}

export async function registrarAuditoria({ idIntegracao, schema = null, acao, entidade = null,
  idRegistro = null, detalhes = null, ip = null } = {}) {
  try {
    await getCorePool().query(
      `INSERT INTO integracao_auditoria
        (id_integracao, schema_name, acao, entidade, id_registro, detalhes, ip, criado_em)
       VALUES (?,?,?,?,?,?,?,NOW())`,
      [idIntegracao || null, schema || null, acao || 'api', entidade || null,
        idRegistro != null ? String(idRegistro).slice(0, 80) : null,
        detalhes != null ? (typeof detalhes === 'string' ? detalhes : JSON.stringify(detalhes)).slice(0, 4000) : null,
        ip ? String(ip).slice(0, 45) : null]
    );
  } catch { /* auditoria nao pode quebrar a operacao */ }
}

// ---------- Autenticacao da integracao ----------

export async function autenticarCredencial(clientId, clientSecret) {
  if (!clientId || !clientSecret) return null;
  const core = getCorePool();
  const [rows] = await core.query(
    `SELECT i.id, i.slug, i.nome, i.escopos, i.ativo AS int_ativa,
            c.id AS cred_id, c.secret_hash, c.ativo AS cred_ativa
       FROM integracoes i
       JOIN integracao_credenciais c ON c.id_integracao = i.id
      WHERE c.client_id = ? LIMIT 1`, [String(clientId)]
  );
  if (!rows.length) return null;
  const r = rows[0];
  if (!bitOn(r.int_ativa) || !bitOn(r.cred_ativa)) return null;
  if (!verifySecret(clientSecret, r.secret_hash)) return null;
  await core.query('UPDATE integracao_credenciais SET ultimo_uso = NOW() WHERE id = ?', [r.cred_id]);
  return { id: Number(r.id), slug: r.slug, nome: r.nome, escopos: r.escopos };
}

export function emitirToken(integracao) {
  if (!JWT_SECRET) throw new Error('JWT_SECRET nao configurado');
  return jwt.sign(
    { tipo: 'integracao', id_integracao: Number(integracao.id), slug: integracao.slug },
    JWT_SECRET,
    { issuer: JWT_ISS, expiresIn: JWT_TTL, subject: String(integracao.id) }
  );
}

export async function authIntegracao(req, res, next) {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer ')) return res.status(401).json({ error: 'Token de integracao obrigatorio' });
    let payload;
    try {
      payload = jwt.verify(auth.slice(7), JWT_SECRET, { issuer: JWT_ISS, algorithms: ['HS256'] });
    } catch {
      return res.status(401).json({ error: 'Token de integracao invalido ou expirado' });
    }
    if (payload.tipo !== 'integracao' || !payload.id_integracao) {
      return res.status(403).json({ error: 'Token nao e de integracao' });
    }
    const core = getCorePool();
    const [rows] = await core.query(
      'SELECT id, slug, nome, escopos, ativo FROM integracoes WHERE id = ?', [Number(payload.id_integracao)]
    );
    if (!rows.length || !bitOn(rows[0].ativo)) {
      return res.status(403).json({ error: 'Integracao inativa ou inexistente' });
    }
    req.integracao = {
      id: Number(rows[0].id), slug: rows[0].slug, nome: rows[0].nome, escopos: rows[0].escopos,
    };
    next();
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
}

// ---------- Tenants (empresas) da integracao ----------

function resumoTenant(t, novo) {
  return {
    external_tenant_id: t.external_tenant_id,
    id_cliente: Number(t.id_cliente),
    tenant: t.schema_name,
    nome: t.nome || t.razao_social || t.nome_empresa || null,
    origem_sistema: t.origem_sistema || null,
    novo: !!novo,
  };
}

export async function provisionarEmpresa(integracao, dados = {}) {
  const core = getCorePool();
  const ext = String(dados.external_tenant_id || dados.external_id || '').trim();
  if (!ext) throw new Error('Informe external_tenant_id');
  if (ext.length > 120) throw new Error('external_tenant_id muito longo');
  const [ex] = await core.query(
    `SELECT t.*, c.origem_sistema, c.razao_social, c.nome_empresa
       FROM integracao_tenants t
       LEFT JOIN clientes c ON c.id_cliente = t.id_cliente
      WHERE t.id_integracao = ? AND t.external_tenant_id = ? LIMIT 1`,
    [integracao.id, ext]
  );
  if (ex.length) {
    if (!bitOn(ex[0].ativo)) throw new Error('Empresa/tenant inativo nesta integracao');
    return resumoTenant(ex[0], false);
  }
  const login = `int_${String(integracao.slug).slice(0, 10)}_${crypto.randomBytes(8).toString('hex')}`
    .replace(/[^A-Za-z0-9_]/g, '_');
  const senha = crypto.randomBytes(24).toString('hex');
  const nome = String(dados.nome || dados.nome_empresa || dados.razao_social || ext).slice(0, 160);
  const emp = await criarEmpresa({
    id_conta: null, login, senha,
    nome_empresa: dados.nome_empresa || nome,
    razao_social: dados.razao_social || nome,
    tipo_documento: dados.tipo_documento || (digits(dados.cnpj).length === 11 ? 'CPF' : 'CNPJ'),
    cnpj: digits(dados.cnpj || dados.cpf) || null,
    cei: digits(dados.cei) || null,
    endereco: dados.endereco || null,
    responsavel_nome: dados.responsavel_nome || null,
    responsavel_cpf: digits(dados.responsavel_cpf) || null,
    origem_sistema: integracao.slug,
  });
  await core.query(
    `INSERT INTO integracao_tenants
      (id_integracao, id_cliente, schema_name, external_tenant_id, nome, ativo, criado_em, atualizado_em)
     VALUES (?,?,?,?,?,1,NOW(),NOW())`,
    [integracao.id, emp.id_cliente, emp.schema, ext, nome]
  );
  return {
    external_tenant_id: ext, id_cliente: Number(emp.id_cliente), tenant: emp.schema,
    nome, origem_sistema: integracao.slug, novo: true,
  };
}

export async function listarEmpresasIntegracao(integracao) {
  const core = getCorePool();
  const [rows] = await core.query(
    `SELECT t.external_tenant_id, t.id_cliente, t.schema_name, t.nome, t.ativo,
            t.criado_em, t.atualizado_em, c.origem_sistema, c.razao_social, c.nome_empresa, c.cnpj
       FROM integracao_tenants t
       LEFT JOIN clientes c ON c.id_cliente = t.id_cliente
      WHERE t.id_integracao = ? ORDER BY t.id`, [integracao.id]
  );
  return rows.map((t) => ({
    external_tenant_id: t.external_tenant_id,
    id_cliente: Number(t.id_cliente),
    tenant: t.schema_name,
    nome: t.nome || t.razao_social || t.nome_empresa || null,
    origem_sistema: t.origem_sistema || null,
    ativo: bitOn(t.ativo) ? 1 : 0,
    criado_em: t.criado_em,
    atualizado_em: t.atualizado_em,
  }));
}

export async function buscarTenant(integracao, externalTenantId) {
  const [rows] = await getCorePool().query(
    `SELECT t.*, c.origem_sistema, c.razao_social, c.nome_empresa
       FROM integracao_tenants t
       LEFT JOIN clientes c ON c.id_cliente = t.id_cliente
      WHERE t.id_integracao = ? AND t.external_tenant_id = ?
        AND t.ativo = 1 AND c.ativo = 1 LIMIT 1`,
    [integracao.id, String(externalTenantId || '')]
  );
  if (!rows.length) return null;
  return {
    id: Number(rows[0].id), id_cliente: Number(rows[0].id_cliente),
    schema_name: rows[0].schema_name, external_tenant_id: rows[0].external_tenant_id,
    nome: rows[0].nome || rows[0].razao_social || rows[0].nome_empresa || null,
    origem_sistema: rows[0].origem_sistema || null,
  };
}

// ---------- CRUD no tenant ----------

async function resolverEmpregadorId(pool, integracao, body = {}) {
  if (body.id_empregador != null) return Number(body.id_empregador) || null;
  if (body.id_Empregador != null) return Number(body.id_Empregador) || null;
  if (body.external_empregador_id != null) {
    const ext = String(body.external_empregador_id).trim();
    const [rows] = await pool.query(
      'SELECT id_Empregador FROM empregadores WHERE id_integracao = ? AND external_id = ? LIMIT 1',
      [integracao.id, ext]
    );
    if (!rows.length) throw new Error('Empregador externo nao encontrado: ' + ext);
    return Number(rows[0].id_Empregador);
  }
  return undefined;
}

export async function upsertEmpregador(pool, integracao, externalId, body = {}) {
  const ext = String(externalId || body.external_id || '').trim();
  if (!ext) throw new Error('Informe external_id do empregador');
  const nome = String(body.nome || body.razao_social || body.RazaoSocial || body.name || '').trim().slice(0, 50);
  if (!nome) throw new Error('Informe o nome/razao social do empregador');
  const doc = digits(body.cnpj || body.CNPJ_CPF || body.documento || body.cpf) || null;
  const cei = digits(body.cei || body.CEI) || null;
  const resp = digits(body.responsavel_cpf || body.ResponsavelCPF) || null;
  const local = String(body.local || body.Local || '').trim().slice(0, 100) || null;
  const cpf = digits(body.cpf || body.CPF) || (doc && doc.length === 11 ? doc : null);

  const [ex] = await pool.query(
    'SELECT id_Empregador FROM empregadores WHERE id_integracao = ? AND external_id = ? LIMIT 1',
    [integracao.id, ext]
  );
  if (ex.length) {
    const id = Number(ex[0].id_Empregador);
    await pool.query(
      `UPDATE empregadores
          SET RazaoSocial=?, Local=?, CNPJ_CPF=?, CEI=?, CPF=?, ResponsavelCPF=?,
              DataAtualizacao=NOW()
        WHERE id_Empregador=?`,
      [nome, local, doc, cei, cpf, resp, id]
    );
    return { id_Empregador: id, external_id: ext, nome, cnpj: doc, criado: false };
  }
  if (doc) {
    const [exDoc] = await pool.query(
      `SELECT id_Empregador FROM empregadores
        WHERE CNPJ_CPF = ? AND (external_id IS NULL OR external_id = '') LIMIT 1`, [doc]
    );
    if (exDoc.length) {
      const id = Number(exDoc[0].id_Empregador);
      await pool.query(
        `UPDATE empregadores
            SET RazaoSocial=?, Local=?, CEI=?, CPF=?, ResponsavelCPF=?,
                origem_sistema=COALESCE(origem_sistema, ?), id_integracao=COALESCE(id_integracao, ?),
                external_id=COALESCE(external_id, ?), DataAtualizacao=NOW()
          WHERE id_Empregador=?`,
        [nome, local, cei, cpf, resp, integracao.slug, integracao.id, ext, id]
      );
      return { id_Empregador: id, external_id: ext, nome, cnpj: doc, criado: false };
    }
  }
  const [r] = await pool.query(
    `INSERT INTO empregadores
      (RazaoSocial, Local, CNPJ_CPF, CEI, CPF, ResponsavelCPF,
       origem_sistema, id_integracao, external_id, DataAtualizacao)
     VALUES (?,?,?,?,?,?,?,?,?,NOW())`,
    [nome, local, doc, cei, cpf, resp, integracao.slug, integracao.id, ext]
  );
  return { id_Empregador: Number(r.insertId), external_id: ext, nome, cnpj: doc, criado: true };
}

export async function upsertFuncionario(pool, integracao, externalId, body = {}) {
  const ext = String(externalId || body.external_id || '').trim();
  if (!ext) throw new Error('Informe external_id do funcionario');
  const nome = String(body.nome || body.name || body.Nome || '').trim().slice(0, 52);
  if (!nome) throw new Error('Informe o nome do funcionario');
  const cpf = digits(body.cpf || body.CPF) || null;
  const pis = digits(body.pis || body.PIS || body.registration) || null;
  if (!cpf && !pis) throw new Error('Informe cpf ou pis do funcionario');
  const matricula = body.matricula != null ? Number(body.matricula) : (body.Matricula != null ? Number(body.Matricula) : null);
  const codigo = body.codigo != null ? Number(body.codigo) : (body.Codigo != null ? Number(body.Codigo) : null);
  const senha = body.senha || body.Senha || null;
  const idEmp = await resolverEmpregadorId(pool, integracao, body);

  const [ex] = await pool.query(
    'SELECT id_pessoa FROM pessoas WHERE id_integracao = ? AND external_id = ? LIMIT 1',
    [integracao.id, ext]
  );
  if (ex.length) {
    const id = Number(ex[0].id_pessoa);
    await pool.query(
      `UPDATE pessoas
          SET Nome=?, PIS=COALESCE(?, PIS), CPF=COALESCE(?, CPF), Matricula=COALESCE(?, Matricula),
              Codigo=COALESCE(?, Codigo), Senha=COALESCE(?, Senha),
              id_Empregador=COALESCE(?, id_Empregador), DataAtualizacao=NOW()
        WHERE id_pessoa=?`,
      [nome, pis, cpf, matricula, codigo, senha, idEmp !== undefined ? idEmp : null, id]
    );
    return { id_pessoa: id, external_id: ext, nome, cpf, pis, id_Empregador: idEmp, criado: false };
  }
  if (cpf || pis) {
    const [exDoc] = await pool.query(
      `SELECT id_pessoa FROM pessoas
        WHERE ((? IS NOT NULL AND CPF = ?) OR (? IS NOT NULL AND PIS = ?))
          AND (external_id IS NULL OR external_id = '') LIMIT 1`,
      [cpf, cpf, pis, pis]
    );
    if (exDoc.length) {
      const id = Number(exDoc[0].id_pessoa);
      await pool.query(
        `UPDATE pessoas
            SET Nome=?, Matricula=COALESCE(?, Matricula), Codigo=COALESCE(?, Codigo),
                Senha=COALESCE(?, Senha), id_Empregador=COALESCE(?, id_Empregador),
                origem_sistema=COALESCE(origem_sistema, ?), id_integracao=COALESCE(id_integracao, ?),
                external_id=COALESCE(external_id, ?), DataAtualizacao=NOW()
          WHERE id_pessoa=?`,
        [nome, matricula, codigo, senha, idEmp !== undefined ? idEmp : null,
          integracao.slug, integracao.id, ext, id]
      );
      return { id_pessoa: id, external_id: ext, nome, cpf, pis, id_Empregador: idEmp, criado: false };
    }
  }
  const [r] = await pool.query(
    `INSERT INTO pessoas
      (PIS, CPF, Nome, Codigo, Senha, Matricula, Admin, id_Empregador,
       Excluido, ExcluidoDefinitivo, DataAtualizacao, origem_sistema, id_integracao, external_id)
     VALUES (?,?,?,?,?,?,0,?,0,0,NOW(),?,?,?)`,
    [pis, cpf, nome, codigo, senha, matricula, idEmp !== undefined ? idEmp : null,
      integracao.slug, integracao.id, ext]
  );
  return {
    id_pessoa: Number(r.insertId), external_id: ext, nome, cpf, pis,
    id_Empregador: idEmp !== undefined ? idEmp : null, criado: true,
  };
}

export async function upsertRep(pool, integracao, externalId, body = {}) {
  const ext = String(externalId || body.external_id || '').trim();
  if (!ext) throw new Error('Informe external_id do REP');
  const serial = String(body.serial ?? body.Serial ?? body.numero_serie ?? '').trim();
  const idNum = Number(digits(serial));
  if (!serial || !Number.isInteger(idNum) || idNum <= 0) {
    throw new Error('Informe o numero de serie numerico do REP');
  }
  const nome = String(body.nome || body.Nome || ('REP ' + serial)).trim().slice(0, 50) || null;
  const ip = body.ip ?? body.IpAddress ?? null;
  const porta = Number(body.porta ?? body.Porta) || 443;
  const passcode = body.passcode ?? body.Passcode ?? null;
  const repType = String(body.rep_type ?? body.REPType ?? body.portaria ?? '1510');
  const modo = String(body.modo ?? body.ModoConexao ?? 'nuvem_puxa') === 'rep_empurra' ? 'rep_empurra' : 'nuvem_puxa';
  const tipoEquip = String(body.tipo_equipamento ?? body.TipoEquipamento ?? 'idclass') === 'idclass_facial'
    ? 'idclass_facial' : 'idclass';
  const idEmp = await resolverEmpregadorId(pool, integracao, body);

  let idExistente = null;
  const [ex] = await pool.query(
    'SELECT id_Equipamento FROM equipamentos WHERE id_integracao = ? AND external_id = ? LIMIT 1',
    [integracao.id, ext]
  );
  if (ex.length) idExistente = Number(ex[0].id_Equipamento);
  else {
    const [exId] = await pool.query(
      'SELECT id_Equipamento, id_integracao, external_id FROM equipamentos WHERE id_Equipamento = ? LIMIT 1',
      [idNum]
    );
    if (exId.length) {
      if (exId[0].external_id && (Number(exId[0].id_integracao) !== integracao.id
          || String(exId[0].external_id) !== ext)) {
        throw new Error('REP ja cadastrado por outra integracao');
      }
      idExistente = idNum;
    }
  }

  const client = new IdCloudClient(pool);
  if (idExistente) {
    const campos = {
      Nome: nome, serial, IpAddress: ip, Porta: porta, REPType: repType,
      ModoConexao: modo, TipoEquipamento: tipoEquip,
    };
    if (passcode !== null && passcode !== undefined && String(passcode) !== '') campos.Passcode = String(passcode);
    if (idEmp !== undefined) campos.id_Empregador = idEmp;
    await client.atualizarEquipamento(idExistente, campos);
    await pool.query(
      `UPDATE equipamentos
          SET origem_sistema = COALESCE(origem_sistema, ?), id_integracao = COALESCE(id_integracao, ?),
              external_id = COALESCE(external_id, ?)
        WHERE id_Equipamento = ?`,
      [integracao.slug, integracao.id, ext, idExistente]
    );
    return { id_Equipamento: idExistente, external_id: ext, serial, nome, criado: false };
  }

  await pool.query(
    `INSERT INTO equipamentos
      (id_Equipamento, Serial, Nome, IpAddress, Porta, Passcode, REPType, ModoConexao,
       TipoEquipamento, Ativo, id_Empregador, origem_sistema, id_integracao, external_id, DataAtualizacao)
     VALUES (?,?,?,?,?,?,?,?,?,1,?,?,?,?,NOW())`,
    [idNum, serial, nome, ip, porta, passcode, repType, modo, tipoEquip,
      idEmp !== undefined ? idEmp : null, integracao.slug, integracao.id, ext]
  );
  return { id_Equipamento: idNum, external_id: ext, serial, nome, criado: true };
}

export async function upsertIdface(pool, integracao, externalId, body = {}) {
  const ext = String(externalId || body.external_id || '').trim();
  if (!ext) throw new Error('Informe external_id do iDFace');
  const serial = String(body.serial ?? body.Serial ?? body.numero_serie ?? '').trim();
  if (!serial) throw new Error('Informe o numero de serie do iDFace');
  const deviceId = digits(body.device_id ?? body.deviceId ?? body.device_id);
  if (!deviceId) throw new Error('Informe o device ID do iDFace');
  const nome = String(body.nome || ('iDFace ' + serial)).trim().slice(0, 100);
  const portaria = String(body.portaria ?? body.formato ?? '671') === '595' ? '595' : '671';
  const idcloudCode = body.idcloud_code ?? body.idcloudCode ?? null;
  const idEmp = await resolverEmpregadorId(pool, integracao, body);

  let idExistente = null;
  const [ex] = await pool.query(
    'SELECT id FROM idface_dispositivos WHERE id_integracao = ? AND external_id = ? LIMIT 1',
    [integracao.id, ext]
  );
  if (ex.length) idExistente = Number(ex[0].id);
  else {
    const [dup] = await pool.query(
      `SELECT id, id_integracao, external_id FROM idface_dispositivos
        WHERE ativo = 1 AND (serial = ? OR device_id = ?) LIMIT 1`, [serial, deviceId]
    );
    if (dup.length) {
      if (dup[0].external_id && (Number(dup[0].id_integracao) !== integracao.id
          || String(dup[0].external_id) !== ext)) {
        throw new Error('iDFace ja cadastrado por outra integracao');
      }
      idExistente = Number(dup[0].id);
    }
  }

  if (idExistente) {
    const campos = {
      nome, serial, device_id: deviceId, portaria, idcloud_code: idcloudCode,
    };
    if (idEmp !== undefined) campos.id_Empregador = idEmp;
    await atualizarDispositivo(pool, idExistente, campos);
    await pool.query(
      `UPDATE idface_dispositivos
          SET origem_sistema = COALESCE(origem_sistema, ?), id_integracao = COALESCE(id_integracao, ?),
              external_id = COALESCE(external_id, ?)
        WHERE id = ?`,
      [integracao.slug, integracao.id, ext, idExistente]
    );
    const [rows] = await pool.query('SELECT * FROM idface_dispositivos WHERE id = ?', [idExistente]);
    return { ...rows[0], external_id: ext, criado: false };
  }

  const disp = await criarDispositivo(pool, {
    nome, serial, deviceId, portaria, idcloudCode,
    idEmpregador: idEmp !== undefined ? idEmp : null,
  });
  await pool.query(
    `UPDATE idface_dispositivos
        SET origem_sistema = ?, id_integracao = ?, external_id = ? WHERE id = ?`,
    [integracao.slug, integracao.id, ext, disp.id]
  );
  const [rows] = await pool.query('SELECT * FROM idface_dispositivos WHERE id = ?', [disp.id]);
  return { ...(rows[0] || disp), external_id: ext, criado: true };
}

// Vincula funcionarios do empregador a um REP iDClass (equip_pessoa).
export async function definirFuncionariosDoRep(pool, integracao, externalRepId, body = {}) {
  const ext = String(externalRepId || body.external_id || '').trim();
  const [reps] = await pool.query(
    'SELECT id_Equipamento FROM equipamentos WHERE id_integracao = ? AND external_id = ? LIMIT 1',
    [integracao.id, ext]
  );
  if (!reps.length) { const e = new Error('REP nao encontrado: ' + ext); e.status = 404; throw e; }
  const lista = body.funcionarios_external_ids || body.external_ids || body.funcionarios || [];
  if (!Array.isArray(lista)) throw new Error('Envie funcionarios_external_ids como array');
  const ids = [];
  for (const item of lista) {
    const extF = typeof item === 'string' ? item : item?.external_id;
    if (!extF) continue;
    const [p] = await pool.query(
      `SELECT id_pessoa FROM pessoas
        WHERE id_integracao = ? AND external_id = ? AND ExcluidoDefinitivo = 0 LIMIT 1`,
      [integracao.id, String(extF)]
    );
    if (!p.length) throw new Error('Funcionario externo nao encontrado: ' + extF);
    ids.push(Number(p[0].id_pessoa));
  }
  const idEquip = Number(reps[0].id_Equipamento);
  await new IdCloudClient(pool).definirVinculos(idEquip, ids);
  return { id_Equipamento: idEquip, external_id: ext, vinculados: ids.length };
}

export async function listarFuncionariosDoRep(pool, integracao, externalRepId) {
  const ext = String(externalRepId || '').trim();
  const [reps] = await pool.query(
    'SELECT id_Equipamento FROM equipamentos WHERE id_integracao = ? AND external_id = ? LIMIT 1',
    [integracao.id, ext]
  );
  if (!reps.length) { const e = new Error('REP nao encontrado: ' + ext); e.status = 404; throw e; }
  const [rows] = await pool.query(
    `SELECT p.id_pessoa, p.external_id, p.Nome, p.PIS, p.CPF, p.id_Empregador,
            ep.UltimoEnvio
       FROM equip_pessoa ep
       JOIN pessoas p ON p.id_pessoa = ep.id_Pessoa
      WHERE ep.id_Equipamento = ? ORDER BY p.Nome`, [Number(reps[0].id_Equipamento)]
  );
  return rows;
}

// ---------- Listagens / leitura ----------

export async function listarEmpregadores(pool) {
  const [rows] = await pool.query(
    `SELECT id_Empregador, RazaoSocial, Local, CNPJ_CPF, CEI, CPF, ResponsavelCPF,
            origem_sistema, id_integracao, external_id, DataAtualizacao
       FROM empregadores ORDER BY RazaoSocial, id_Empregador`
  );
  return rows;
}

export async function listarFuncionarios(pool) {
  const [rows] = await pool.query(
    `SELECT id_pessoa, PIS, CPF, Nome, Codigo, Matricula, id_Empregador,
            origem_sistema, id_integracao, external_id, DataAtualizacao
       FROM pessoas WHERE ExcluidoDefinitivo = 0 ORDER BY Nome`
  );
  return rows;
}

export async function listarReps(pool) {
  const client = new IdCloudClient(pool);
  const rows = await client.listarEquipamentos();
  return rows.map((r) => ({
    id_Equipamento: r.id_Equipamento, serial: r.Serial, nome: r.Nome,
    ip: r.IpAddress, porta: r.Porta, rep_type: r.REPType, modo: r.ModoConexao,
    tipo_equipamento: r.TipoEquipamento, ativo: Number(r.ativo) === 1 ? 1 : 0,
    id_empregador: r.id_Empregador, empregador: r.Empregador,
    origem_sistema: r.origem_sistema || null, external_id: r.external_id || null,
    usuarios_rep: Number(r.usuarios_rep) || 0, pessoas_cloud: Number(r.pessoas_cloud) || 0,
    ultima_marcacao: r.last_sync || null,
  }));
}

export async function listarIdfaces(pool) {
  const rows = await listarDispositivos(pool);
  return rows.map((d) => ({
    id: d.id, nome: d.nome, serial: d.serial, device_id: d.device_id,
    idcloud_code: d.idcloud_code, portaria: d.portaria,
    ativo: Number(d.ativo_num ?? d.ativo) === 1 ? 1 : 0,
    id_empregador: d.id_Empregador, empregador: d.Empregador,
    origem_sistema: d.origem_sistema || null, external_id: d.external_id || null,
    usuarios: Number(d.usuarios) || 0, faces: Number(d.faces) || 0,
    marcacoes: Number(d.marcacoes) || 0, pendentes: Number(d.pendentes) || 0,
    ultimo_contato: d.ultimo_contato, ultima_sync: d.ultima_sync, ultimo_erro: d.ultimo_erro,
    token: d.token,
  }));
}

export async function listarMarcacoes(pool, { desde = null, ate = null, limite = 1000 } = {}) {
  const lim = Math.min(Math.max(Number(limite) || 1000, 1), 5000);
  const out = [];
  let sql1 = `SELECT a.id_Equipamento, a.PIS, a.NSR, a.Data, a.Tipo, a.Dado,
                     e.Nome AS equipamento, e.external_id AS equipamento_external_id
                FROM afd a
                LEFT JOIN equipamentos e ON e.id_Equipamento = a.id_Equipamento
               WHERE a.Tipo = 3`;
  const p1 = [];
  if (desde) { sql1 += ' AND a.Data >= ?'; p1.push(desde); }
  if (ate) { sql1 += ' AND a.Data <= ?'; p1.push(ate); }
  sql1 += ' ORDER BY a.Data ASC, a.NSR ASC LIMIT ?';
  p1.push(lim);
  const [r1] = await pool.query(sql1, p1);
  for (const r of r1) {
    const doc = extrairDocumento(r.Dado) || (r.PIS != null ? String(r.PIS) : null);
    out.push({
      origem: 'idclass', tipo_equipamento: 'idclass',
      equipamento_external_id: r.equipamento_external_id || null,
      equipamento_id: r.id_Equipamento, equipamento_nome: r.equipamento || null,
      device_user_id: null, documento: doc || null, nsr: r.NSR,
      data_hora: r.Data, data_hora_utc: r.Data, fuso: null,
      tipo_registro: String(r.Tipo || '3'), linha: r.Dado,
    });
  }
  let sql2 = `SELECT m.id_dispositivo, m.device_user_id, m.documento, m.nsr,
                     m.data_hora, m.data_hora_utc, m.fuso, m.tipo_registro, m.origem, m.linha,
                     d.nome AS equipamento, d.external_id AS equipamento_external_id
                FROM idface_marcacoes m
                LEFT JOIN idface_dispositivos d ON d.id = m.id_dispositivo
               WHERE 1=1`;
  const p2 = [];
  if (desde) { sql2 += ' AND m.data_hora >= ?'; p2.push(desde); }
  if (ate) { sql2 += ' AND m.data_hora <= ?'; p2.push(ate); }
  sql2 += ' ORDER BY m.data_hora ASC, m.nsr ASC LIMIT ?';
  p2.push(lim);
  const [r2] = await pool.query(sql2, p2);
  for (const r of r2) {
    out.push({
      origem: r.origem || 'export_afd', tipo_equipamento: 'idface',
      equipamento_external_id: r.equipamento_external_id || null,
      equipamento_id: r.id_dispositivo, equipamento_nome: r.equipamento || null,
      device_user_id: r.device_user_id, documento: r.documento || null, nsr: r.nsr,
      data_hora: r.data_hora, data_hora_utc: r.data_hora_utc, fuso: r.fuso,
      tipo_registro: r.tipo_registro || '3', linha: r.linha,
    });
  }
  out.sort((a, b) => new Date(a.data_hora || 0) - new Date(b.data_hora || 0)
    || (Number(a.nsr) || 0) - (Number(b.nsr) || 0));
  return out.slice(0, lim);
}

export async function listarUsuariosIdface(pool, idDispositivo, { comFoto = false } = {}) {
  const { listarUsuarios } = await import('./idface.js');
  return listarUsuarios(pool, idDispositivo, { comFoto });
}

export async function resumoEmpresa(pool) {
  const [[emp]] = await pool.query('SELECT COUNT(*) AS n FROM empregadores');
  const [[pes]] = await pool.query('SELECT COUNT(*) AS n FROM pessoas WHERE ExcluidoDefinitivo = 0');
  const [[rep]] = await pool.query('SELECT COUNT(*) AS n FROM equipamentos');
  const [[idf]] = await pool.query('SELECT COUNT(*) AS n FROM idface_dispositivos WHERE ativo = 1');
  const [[mar]] = await pool.query('SELECT COUNT(*) AS n FROM afd WHERE Tipo = 3');
  const [[marI]] = await pool.query('SELECT COUNT(*) AS n FROM idface_marcacoes');
  return {
    empregadores: Number(emp.n) || 0, funcionarios: Number(pes.n) || 0,
    reps: Number(rep.n) || 0, idfaces: Number(idf.n) || 0,
    marcacoes_idclass: Number(mar.n) || 0, marcacoes_idface: Number(marI.n) || 0,
  };
}

export { novoToken };
