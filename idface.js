// idface.js — coletor do iDFace (push oficial) para o iZCloud.
//
// O iDFace NAO e' REP-P: ele so entrega marcacoes (`access_logs`) e o AFD do
// proprio coletor (595/671). Quem trata jornada e emite AFD/AFDT/ACJEF/AEJ
// fiscal e' o REP-P/PTRP do cliente (MultiPonto, etc.). O iZCloud guarda:
//   - o dispositivo e o token do push;
//   - a fila de comandos e os resultados (auditoria);
//   - as marcacoes cruas + o AFD bruto;
//   - o vinculo versionado device_user_id <-> pessoa.
//
// Formato oficial do push (medido no iDFace 6.26.4 em 05/11/2026):
//   GET  /api/idface/<token>/push?deviceId=...&uuid=...
//     -> {verb, endpoint, body, contentType} ou {transactions:[]}
//   POST /api/idface/<token>/result?deviceId=...&uuid=...&endpoint=...
//     -> {response: ...} ou {error: ...}
import crypto from 'crypto';
import { extrairDocumento } from './afd.js';

const TIPOS_BATIDA = new Set(['3', '7']);
const FOTO_LOTE = Math.max(1, Number(process.env.IDFACE_FOTO_LOTE || 10));
const SYNC_INTERVALO_PADRAO = Math.max(30, Number(process.env.IDFACE_SYNC_INTERVALO || 300));

export function novoToken() {
  return crypto.randomBytes(24).toString('hex'); // 48 chars
}

function soDigitos(v) {
  return String(v || '').replace(/\D/g, '');
}

function bitLigado(v) {
  if (Buffer.isBuffer(v)) return v[0] === 1 || v.toString() === '1';
  if (typeof v === 'boolean') return v;
  return Number(v) === 1 || String(v) === '1' || /^true$/i.test(String(v));
}

function docNormalizado(v) {
  const d = soDigitos(v);
  if (!d) return '';
  // 671 do iDFace manda 12 digitos (zero a esquerda). Guardamos 11.
  return d.length === 12 && d.startsWith('0') ? d.slice(1) : d;
}

function fusoDeDh(dh) {
  const m = String(dh || '').match(/([+-]\d{4})$/);
  return m ? m[1] : null;
}

function dataDeAfd1510(linha) {
  const d = linha.substring(10, 12);
  const m = linha.substring(12, 14);
  const y = linha.substring(14, 18);
  const hh = linha.substring(18, 20);
  const mm = linha.substring(20, 22);
  if (!/^\d{2}$/.test(d) || !/^\d{2}$/.test(m) || !/^\d{4}$/.test(y)) return null;
  const data = new Date(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm), 0);
  return Number.isNaN(data.getTime()) ? null : data;
}

function dataDeDh(dh) {
  const data = new Date(dh);
  return Number.isNaN(data.getTime()) ? null : data;
}

// Parse do AFD do iDFace (tipo 3) e, por compatibilidade, do tipo 7 do REP-P
// (que o RHiD usa). Devolve uma lista de marcacoes normalizadas.
export function parseAfdIdface(texto) {
  const linhas = String(texto || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const marcacoes = [];
  for (const linha of linhas) {
    const tipo = linha[9];
    if (!TIPOS_BATIDA.has(tipo)) continue;
    const nsr = parseInt(linha.substring(0, 9), 10);
    if (!Number.isFinite(nsr)) continue;

    let dataHora = null;
    let documento = '';
    let fuso = null;
    let sha256 = null;

    if (tipo === '3') {
      const is671 = linha.length > 14 && linha[14] === '-';
      if (is671) {
        const dh = linha.substring(10, 34);
        dataHora = dataDeDh(dh);
        fuso = fusoDeDh(dh);
        documento = extrairDocumento(linha);
      } else {
        dataHora = dataDeAfd1510(linha);
        documento = extrairDocumento(linha);
      }
    } else {
      // tipo 7 (REP-P): DH marcacao + CPF + DH gravacao + coletor + on/off + hash
      const dh = linha.substring(10, 34);
      dataHora = dataDeDh(dh);
      fuso = fusoDeDh(dh);
      documento = docNormalizado(linha.substring(34, 46));
      sha256 = linha.substring(73).replace(/[^a-fA-F0-9]/g, '').slice(0, 64) || null;
    }

    if (!dataHora) continue;
    marcacoes.push({
      nsr,
      tipoRegistro: tipo,
      deviceUserId: null,
      documento: documento || null,
      dataHora,
      dataHoraUtc: dataHora,
      fuso,
      origem: 'export_afd',
      linha,
      sha256,
    });
  }
  return marcacoes;
}

// Parse do `load_objects {object:'access_logs'}`. `time` e' epoch em segundos.
export function parseAccessLogs(json) {
  const obj = typeof json === 'string' ? safeJson(json) : json;
  const logs = Array.isArray(obj) ? obj : (obj?.access_logs || []);
  const out = [];
  for (const l of logs) {
    if (!l || typeof l !== 'object') continue;
    const epoch = Number(l.time);
    const dataHora = Number.isFinite(epoch) && epoch > 0 ? new Date(epoch * 1000) : null;
    const id = Number(l.id);
    out.push({
      nsr: Number.isFinite(id) ? id : null,
      tipoRegistro: '3',
      deviceUserId: l.user_id != null ? Number(l.user_id) : null,
      documento: null,
      dataHora,
      dataHoraUtc: dataHora,
      fuso: null,
      origem: 'access_logs',
      linha: JSON.stringify(l),
      sha256: null,
    });
  }
  return out;
}

// Parse do `load_objects {object:'users'}` + `c_users` (CPF em tabela separada,
// medido no iDFace 6.26.4). Devolve um snapshot por device_user_id.
export function parseUsuarios(jsonUsers, jsonCUsers = null) {
  const users = typeof jsonUsers === 'string' ? safeJson(jsonUsers) : jsonUsers;
  const cusers = typeof jsonCUsers === 'string' ? safeJson(jsonCUsers) : jsonCUsers;
  const lista = Array.isArray(users) ? users : (users?.users || []);
  const cpfPorUser = new Map();
  for (const c of (cusers?.c_users || (Array.isArray(cusers) ? cusers : []))) {
    if (c && c.user_id != null) cpfPorUser.set(Number(c.user_id), c.cpf || null);
  }
  return lista.map((u) => ({
    deviceUserId: Number(u.id),
    registration: u.registration ?? null,
    nome: u.name ?? null,
    cpf: cpfPorUser.get(Number(u.id)) || null,
    imageTimestamp: u.image_timestamp != null ? Number(u.image_timestamp) : null,
    lastAccess: u.last_access != null ? Number(u.last_access) : null,
    userTypeId: u.user_type_id != null ? Number(u.user_type_id) : null,
    beginTime: u.begin_time != null ? Number(u.begin_time) : null,
    endTime: u.end_time != null ? Number(u.end_time) : null,
  })).filter((u) => Number.isFinite(u.deviceUserId));
}

function base64Limpo(v) {
  return String(v || '').replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
}

function mimeDaImagem(buf) {
  if (!buf || buf.length < 4) return 'application/octet-stream';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  return 'application/octet-stream';
}

// `user_list_images.fcgi?get_timestamp=1` -> [{ deviceUserId, timestamp }]
export function parseImageInfo(json) {
  const obj = typeof json === 'string' ? safeJson(json) : json;
  if (Array.isArray(obj?.image_info)) {
    return obj.image_info.map((i) => ({
      deviceUserId: Number(i.user_id ?? i.id),
      timestamp: Number(i.timestamp || 0),
    })).filter((i) => Number.isFinite(i.deviceUserId));
  }
  if (Array.isArray(obj?.user_ids)) {
    return obj.user_ids.map((id) => ({ deviceUserId: Number(id), timestamp: 0 }))
      .filter((i) => Number.isFinite(i.deviceUserId));
  }
  return [];
}

// `user_get_image_list.fcgi` / `user_get_image.fcgi` -> fotos em base64.
// A imagem vem pronta do equipamento (jpg/png); o iZCloud guarda e repassa.
export function parseUserImages(json) {
  const obj = typeof json === 'string' ? safeJson(json) : json;
  const arr = Array.isArray(obj?.user_images) ? obj.user_images : null;
  const lista = arr || (obj && obj.image ? [{ id: obj.user_id, timestamp: obj.timestamp, image: obj.image }] : []);
  const out = [];
  for (const item of lista) {
    if (!item || item.error) continue;
    const id = Number(item.id ?? item.user_id ?? obj?.user_id);
    const raw = base64Limpo(item.image);
    if (!Number.isFinite(id) || !raw) continue;
    const bytes = Buffer.from(raw, 'base64');
    out.push({
      deviceUserId: id,
      timestamp: Number(item.timestamp || obj?.timestamp || 0),
      image: raw,
      mime: mimeDaImagem(bytes),
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      tamanho: bytes.length,
    });
  }
  return out;
}

function safeJson(v) {
  try { return JSON.parse(v); } catch { return null; }
}

// Monta o comando no formato single validado no equipamento real. O modo 671
// TEM de ir em `queryString`; `?mode=671` no endpoint devolve a UI HTML.
export function montarComando(row) {
  if (!row) return null;
  let body = row.body;
  if (typeof body === 'string') body = safeJson(body) ?? {};
  const cmd = {
    verb: row.verb || 'POST',
    endpoint: row.endpoint,
    body: body ?? {},
    contentType: row.content_type || 'application/json',
  };
  if (row.query_string) cmd.queryString = row.query_string;
  return cmd;
}

// ---------- Persistencia (pool do tenant) ----------

export async function buscarDispositivoPorSerialOuDeviceId(pool, { serial = null, deviceId = null } = {}) {
  const s = String(serial || '').trim();
  const d = deviceId != null ? String(deviceId).replace(/\D/g, '') : '';
  if (!s && !d) return null;
  const [rows] = await pool.query(
    `SELECT * FROM idface_dispositivos
      WHERE ativo = 1 AND (serial = ? OR device_id = ?) LIMIT 1`,
    [s || null, d || null]
  );
  return rows[0] || null;
}

export async function criarDispositivo(pool, {
  nome, idEquipamento = null, idEmpregador = null, id_Empregador = null,
  portaria = '671', deviceId = null, serial = null,
  idcloudCode = null, idcloud_code = null, syncAuto = 1, syncIntervalo = SYNC_INTERVALO_PADRAO,
} = {}) {
  const serialLimpo = String(serial || '').trim();
  const deviceLimpo = deviceId != null ? String(deviceId).replace(/\D/g, '') : '';
  if (!serialLimpo) throw new Error('Informe o numero de serie do iDFace');
  if (!deviceLimpo) throw new Error('Informe o device ID do iDFace');
  if (serialLimpo.length > 32 || deviceLimpo.length > 20) throw new Error('serial ou device ID invalido');
  const existente = await buscarDispositivoPorSerialOuDeviceId(pool, { serial: serialLimpo, deviceId: deviceLimpo });
  if (existente) {
    throw new Error(`iDFace ja cadastrado (id ${existente.id}). Use o Endereco do Servidor ja gerado na lista.`);
  }
  const token = novoToken();
  const portariaNormalizada = String(portaria) === '595' ? '595' : '671';
  const empregador = idEmpregador ?? id_Empregador ?? null;
  const [res] = await pool.query(
    `INSERT INTO idface_dispositivos
      (token, device_id, serial, idcloud_code, nome, id_Empregador, id_Equipamento, portaria, ativo,
       sync_auto, sync_intervalo, criado_em)
     VALUES (?,?,?,?,?,?,?,?,1,?,?,NOW())`,
    [token, deviceLimpo, serialLimpo, idcloudCode || idcloud_code || null,
      nome || ('iDFace ' + serialLimpo), empregador ? Number(empregador) : null,
      idEquipamento, portariaNormalizada,
      syncAuto ? 1 : 0, Number(syncIntervalo) || SYNC_INTERVALO_PADRAO]
  );
  const [rows] = await pool.query('SELECT * FROM idface_dispositivos WHERE id = ?', [res.insertId]);
  return rows[0];
}

export async function listarDispositivos(pool) {
  const [rows] = await pool.query(
    `SELECT d.*, IF(d.ativo = 1, 1, 0) AS ativo_num,
            e.RazaoSocial AS Empregador, e.CNPJ_CPF AS EmpregadorDoc,
            e.CEI AS EmpregadorCEI,
            (SELECT COUNT(*) FROM idface_marcacoes m WHERE m.id_dispositivo = d.id) AS marcacoes,
            (SELECT COUNT(*) FROM idface_comandos c
              WHERE c.id_dispositivo = d.id AND c.status = 'pendente') AS pendentes,
            (SELECT COUNT(*) FROM idface_comandos c
              WHERE c.id_dispositivo = d.id AND c.status = 'entregue') AS entregues,
            (SELECT COUNT(*) FROM idface_usuarios u WHERE u.id_dispositivo = d.id) AS usuarios,
            (SELECT COUNT(*) FROM idface_usuarios u
              WHERE u.id_dispositivo = d.id AND u.foto IS NOT NULL) AS faces,
            (SELECT MAX(m.data_hora) FROM idface_marcacoes m WHERE m.id_dispositivo = d.id) AS ultima_marcacao,
            (SELECT MAX(r.criado_em) FROM idface_resultados r WHERE r.id_dispositivo = d.id) AS ultimo_resultado
       FROM idface_dispositivos d
       LEFT JOIN empregadores e ON e.id_Empregador = d.id_Empregador
      ORDER BY d.id DESC`
  );
  return rows;
}

export async function buscarDispositivo(pool, id) {
  const [rows] = await pool.query('SELECT * FROM idface_dispositivos WHERE id = ?', [Number(id)]);
  return rows[0] || null;
}

export async function buscarPorToken(pool, token) {
  const [rows] = await pool.query(
    'SELECT * FROM idface_dispositivos WHERE token = ? AND ativo = 1', [String(token || '')]
  );
  return rows[0] || null;
}

export async function atualizarDispositivo(pool, id, campos = {}) {
  const cols = [];
  const vals = [];
  const norm = { ...campos };
  if (norm.syncAuto !== undefined && norm.sync_auto === undefined) norm.sync_auto = bitLigado(norm.syncAuto) ? 1 : 0;
  if (norm.syncIntervalo !== undefined && norm.sync_intervalo === undefined) norm.sync_intervalo = norm.syncIntervalo;
  if (norm.ativo !== undefined) norm.ativo = bitLigado(norm.ativo) ? 1 : 0;
  if (norm.sync_auto !== undefined) norm.sync_auto = bitLigado(norm.sync_auto) ? 1 : 0;
  if (norm.idEmpregador !== undefined && norm.id_Empregador === undefined) norm.id_Empregador = norm.idEmpregador;
  if (norm.id_Empregador !== undefined) norm.id_Empregador = norm.id_Empregador ? Number(norm.id_Empregador) : null;
  if (norm.deviceId !== undefined && norm.device_id === undefined) norm.device_id = norm.deviceId;
  if (norm.idcloudCode !== undefined && norm.idcloud_code === undefined) norm.idcloud_code = norm.idcloudCode;
  if (norm.serial !== undefined || norm.device_id !== undefined) {
    const atual = await buscarDispositivo(pool, Number(id));
    if (!atual) return null;
    const s = norm.serial !== undefined ? String(norm.serial || '').trim() : String(atual.serial || '').trim();
    const d = norm.device_id !== undefined
      ? String(norm.device_id || '').replace(/\D/g, '')
      : String(atual.device_id || '').replace(/\D/g, '');
    if (!s) throw new Error('Informe o numero de serie do iDFace');
    if (!d) throw new Error('Informe o device ID do iDFace');
    if (norm.serial !== undefined) norm.serial = s;
    if (norm.device_id !== undefined) norm.device_id = d;
    const [dup] = await pool.query(
      `SELECT id FROM idface_dispositivos
        WHERE id <> ? AND ativo = 1 AND (device_id = ? OR serial = ?) LIMIT 1`,
      [Number(id), d, s]
    );
    if (dup.length) throw new Error(`iDFace ja cadastrado (id ${dup[0].id}) com este serial/device ID`);
  }
  for (const k of ['nome', 'id_Empregador', 'id_Equipamento', 'portaria', 'device_id', 'serial', 'idcloud_code', 'ativo',
    'sync_auto', 'sync_intervalo', 'ultima_sync', 'ultimo_erro', 'firmware', 'modelo']) {
    if (norm[k] !== undefined) { cols.push(`${k} = ?`); vals.push(norm[k]); }
  }
  if (!cols.length) return buscarDispositivo(pool, id);
  vals.push(Number(id));
  await pool.query(`UPDATE idface_dispositivos SET ${cols.join(', ')} WHERE id = ?`, vals);
  return buscarDispositivo(pool, id);
}

export async function registrarPoll(pool, dispositivo, uuid) {
  await pool.query(
    `UPDATE idface_dispositivos
        SET ultimo_contato = NOW(), ultimo_uuid = ?,
            device_id = COALESCE(device_id, ?)
      WHERE id = ?`,
    [uuid || null, dispositivo.device_id || null, dispositivo.id]
  );
}

export async function enfileirarComando(pool, idDispositivo, {
  verb = 'POST', endpoint, body = {}, queryString = null, contentType = 'application/json',
} = {}) {
  const [res] = await pool.query(
    `INSERT INTO idface_comandos
      (id_dispositivo, verb, endpoint, body, query_string, content_type, status, criado_em)
     VALUES (?,?,?,?,?,?,'pendente',NOW())`,
    [Number(idDispositivo), verb, endpoint, JSON.stringify(body || {}), queryString || null, contentType]
  );
  const [rows] = await pool.query('SELECT * FROM idface_comandos WHERE id = ?', [res.insertId]);
  return rows[0];
}

// Monta o ciclo completo de sincronizacao do iDFace (um comando por poll).
// Ordem: identidade do aparelho -> usuarios/CPF -> lista de fotos (as fotos
// alteradas sao enfileiradas quando o resultado chega) -> AFD incremental.
export async function enfileirarCicloSync(pool, dispositivo, { forcar = false } = {}) {
  if (!dispositivo) throw new Error('dispositivo invalido');
  if (!forcar && !bitLigado(dispositivo.sync_auto)) return [];
  const id = Number(dispositivo.id);
  const comandos = [];

  const faltamDados = !dispositivo.serial || !dispositivo.device_id || !dispositivo.idcloud_code
    || !dispositivo.firmware;
  if (faltamDados) {
    comandos.push(await enfileirarComando(pool, id, {
      endpoint: 'system_information', body: {},
    }));
  }

  comandos.push(await enfileirarComando(pool, id, {
    endpoint: 'load_objects',
    body: {
      object: 'users', limit: 1000, offset: 0,
      fields: ['id', 'registration', 'name', 'image_timestamp', 'last_access',
        'user_type_id', 'begin_time', 'end_time'],
    },
  }));
  comandos.push(await enfileirarComando(pool, id, {
    endpoint: 'load_objects',
    body: { object: 'c_users', limit: 1000, offset: 0 },
  }));
  comandos.push(await enfileirarComando(pool, id, {
    verb: 'GET', endpoint: 'user_list_images', body: {}, queryString: 'get_timestamp=1',
  }));

  // AFD incremental pelo ultimo NSR (tipo 3) ja gravado neste dispositivo.
  let initialNsr = null;
  try {
    const [rows] = await pool.query(
      `SELECT MAX(nsr) AS nsr FROM idface_marcacoes
        WHERE id_dispositivo = ? AND origem = 'export_afd'`, [id]
    );
    const maxNsr = Number(rows?.[0]?.nsr || 0);
    if (maxNsr > 0) initialNsr = maxNsr + 1;
  } catch { /* primeira coleta ou tabela antiga: exporta completo */ }
  const bodyAfd = initialNsr ? { initial_nsr: initialNsr } : {};
  comandos.push(await enfileirarComando(pool, id, {
    endpoint: 'export_afd',
    body: bodyAfd,
    queryString: String(dispositivo.portaria) === '671' ? 'mode=671' : null,
  }));

  await pool.query('UPDATE idface_dispositivos SET ultima_sync = NOW() WHERE id = ?', [id]);
  return comandos;
}

// Chamado em cada /push: se nao ha comando na fila e o intervalo venceu,
// enfileira o ciclo automatico. Assim o aparelho so precisa apontar a URL de
// push para o iZCloud; nao e' necessario disparar coleta manual.
export async function agendarSyncAutomatica(pool, dispositivo) {
  if (!dispositivo) return null;
  if (!bitLigado(dispositivo.sync_auto)) return null;
  const id = Number(dispositivo.id);
  try {
    const [pend] = await pool.query(
      `SELECT COUNT(*) AS n FROM idface_comandos
        WHERE id_dispositivo = ? AND status IN ('pendente', 'entregue')`, [id]
    );
    if (Number(pend?.[0]?.n || 0) > 0) return null;
    const [due] = await pool.query(
      `SELECT (ultima_sync IS NULL OR TIMESTAMPDIFF(SECOND, ultima_sync, NOW()) >= COALESCE(sync_intervalo, ?)) AS due
         FROM idface_dispositivos WHERE id = ?`, [SYNC_INTERVALO_PADRAO, id]
    );
    if (!due.length || !Number(due[0].due)) return null;
    return await enfileirarCicloSync(pool, dispositivo);
  } catch {
    return null;
  }
}

export async function listarComandos(pool, idDispositivo, limite = 50) {
  const [rows] = await pool.query(
    `SELECT id, verb, endpoint, body, query_string, status, criado_em, entregue_em,
            concluido_em, erro
       FROM idface_comandos WHERE id_dispositivo = ?
      ORDER BY id DESC LIMIT ?`,
    [Number(idDispositivo), Math.min(Number(limite) || 50, 200)]
  );
  return rows;
}

export async function proximoComando(pool, idDispositivo) {
  // Se o equipamento pegou um comando e nunca reportou (offline/rede), devolve
  // para a fila depois de 5 min. Sem isso a fila trava para sempre.
  await pool.query(
    `UPDATE idface_comandos
        SET status = 'pendente', entregue_em = NULL
      WHERE id_dispositivo = ? AND status = 'entregue'
        AND entregue_em < DATE_SUB(NOW(), INTERVAL 5 MINUTE)`,
    [Number(idDispositivo)]
  );

  const [rows] = await pool.query(
    `SELECT c.* FROM idface_comandos c
      WHERE c.id_dispositivo = ? AND c.status = 'pendente'
        AND NOT EXISTS (
          SELECT 1 FROM idface_comandos e
           WHERE e.id_dispositivo = c.id_dispositivo AND e.status = 'entregue'
        )
      ORDER BY c.id ASC LIMIT 1`,
    [Number(idDispositivo)]
  );
  if (!rows.length) return null;
  await pool.query(
    `UPDATE idface_comandos SET status = 'entregue', entregue_em = NOW() WHERE id = ?`,
    [rows[0].id]
  );
  return rows[0];
}

export async function concluirComando(pool, idDispositivo, endpoint, erro = null) {
  const [rows] = await pool.query(
    `SELECT * FROM idface_comandos
      WHERE id_dispositivo = ? AND status = 'entregue'
        AND (? IS NULL OR endpoint = ?)
      ORDER BY id ASC LIMIT 1`,
    [Number(idDispositivo), endpoint || null, endpoint || null]
  );
  if (!rows.length) return null;
  await pool.query(
    `UPDATE idface_comandos
        SET status = ?, concluido_em = NOW(), erro = ?
      WHERE id = ?`,
    [erro ? 'erro' : 'concluido', erro ? String(erro).slice(0, 255) : null, rows[0].id]
  );
  return rows[0];
}

// Evita gravar fotos em base64 duas vezes na auditoria (elas ja ficam em
// idface_usuarios). Mantem a estrutura e os metadados para diagnostico.
export function sanitizarRespostaAuditoria(endpoint, response) {
  const ep = String(endpoint || '');
  let obj = response;
  if (typeof obj === 'string') {
    if (!/^user_get_image/.test(ep)) return obj;
    obj = safeJson(obj);
    if (!obj) return `[${String(response).length} bytes omitidos]`;
  }
  if (/^user_get_image/.test(ep) && obj && typeof obj === 'object') {
    const clonar = (item) => {
      if (!item || typeof item !== 'object') return item;
      const copia = { ...item };
      if (typeof copia.image === 'string') {
        copia.image = `[base64 omitido: ${copia.image.length} chars]`;
      }
      if (Array.isArray(copia.user_images)) copia.user_images = copia.user_images.map(clonar);
      return copia;
    };
    return JSON.stringify(clonar(obj));
  }
  return typeof response === 'string' ? response : JSON.stringify(response);
}

export async function registrarResultado(pool, {
  idDispositivo, endpoint, uuid, response = null, erro = null,
} = {}) {
  const texto = response == null ? null : sanitizarRespostaAuditoria(endpoint, response);
  const [res] = await pool.query(
    `INSERT INTO idface_resultados (id_dispositivo, endpoint, uuid, response, erro, criado_em)
     VALUES (?,?,?,?,?,NOW())`,
    [idDispositivo, endpoint || null, uuid || null, texto, erro ? String(erro).slice(0, 255) : null]
  );
  return res.insertId;
}

export async function salvarMarcacoes(pool, idDispositivo, marcacoes = []) {
  let gravadas = 0;
  for (const m of marcacoes) {
    if (!m || !m.dataHora) continue;
    if (m.nsr == null) continue;
    try {
      await pool.query(
        `INSERT INTO idface_marcacoes
          (id_dispositivo, device_user_id, documento, nsr, data_hora, data_hora_utc,
           fuso, tipo_registro, origem, linha, sha256, criado_em)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,NOW())
         ON DUPLICATE KEY UPDATE
           device_user_id = VALUES(device_user_id),
           documento = VALUES(documento),
           data_hora_utc = VALUES(data_hora_utc),
           linha = VALUES(linha)`,
        [idDispositivo, m.deviceUserId ?? null, m.documento ?? null, m.nsr,
          m.dataHora, m.dataHoraUtc || m.dataHora, m.fuso ?? null,
          m.tipoRegistro || '3', m.origem || 'export_afd', m.linha || null, m.sha256 || null]
      );
      gravadas++;
    } catch {
      // Uma linha ruim nao pode derrubar o lote inteiro.
    }
  }
  if (gravadas) await resolverDeviceUserIds(pool, idDispositivo);
  return gravadas;
}

// Liga as marcacoes do AFD (que trazem PIS/CPF) ao users.id do equipamento,
// usando o snapshot de users/c_users. Sem isso, o consumidor teria duas
// chaves diferentes para a mesma pessoa (documento x device_user_id).
export async function resolverDeviceUserIds(pool, idDispositivo) {
  try {
    await pool.query(
      `UPDATE idface_marcacoes m
         JOIN idface_usuarios u
           ON u.id_dispositivo = m.id_dispositivo
          AND (u.registration = m.documento
               OR u.cpf = m.documento
               OR CAST(u.device_user_id AS CHAR) = m.documento)
          SET m.device_user_id = u.device_user_id
        WHERE m.id_dispositivo = ? AND m.device_user_id IS NULL AND m.documento IS NOT NULL`,
      [Number(idDispositivo)]
    );
  } catch { /* snapshot ausente: o documento continua valendo */ }
}

export async function salvarUsuarios(pool, idDispositivo, usuarios = []) {
  let gravadas = 0;
  for (const u of usuarios) {
    if (!u || u.deviceUserId == null) continue;
    await pool.query(
      `INSERT INTO idface_usuarios
        (id_dispositivo, device_user_id, registration, nome, cpf,
         image_timestamp, last_access, user_type_id, begin_time, end_time, atualizado_em)
       VALUES (?,?,?,?,?,?,?,?,?,?,NOW())
       ON DUPLICATE KEY UPDATE
         registration = VALUES(registration), nome = VALUES(nome),
         cpf = COALESCE(VALUES(cpf), cpf),
         image_timestamp = COALESCE(NULLIF(VALUES(image_timestamp), 0), image_timestamp),
         last_access = COALESCE(VALUES(last_access), last_access),
         user_type_id = VALUES(user_type_id),
         begin_time = VALUES(begin_time), end_time = VALUES(end_time),
         atualizado_em = NOW()`,
      [idDispositivo, u.deviceUserId, u.registration ?? null, u.nome ?? null, u.cpf ?? null,
        u.imageTimestamp ?? null, u.lastAccess ?? null, u.userTypeId ?? null,
        u.beginTime ?? null, u.endTime ?? null]
    );
    gravadas++;
  }
  return gravadas;
}

// Guarda as fotos (face) enviadas pelo equipamento. A imagem fica no tenant
// para o sistema de pontos buscar depois; o iZCloud nao cadastra face nenhuma.
export async function salvarFotosUsuarios(pool, idDispositivo, fotos = []) {
  let gravadas = 0;
  for (const f of fotos) {
    if (!f || f.deviceUserId == null || !f.image) continue;
    await pool.query(
      `INSERT INTO idface_usuarios
        (id_dispositivo, device_user_id, foto, foto_mime, foto_timestamp,
         foto_sha256, foto_tamanho, foto_atualizada_em, image_timestamp, atualizado_em)
       VALUES (?,?,?,?,?,?,?,NOW(),?,NOW())
       ON DUPLICATE KEY UPDATE
         foto = VALUES(foto), foto_mime = VALUES(foto_mime),
         foto_timestamp = VALUES(foto_timestamp), foto_sha256 = VALUES(foto_sha256),
         foto_tamanho = VALUES(foto_tamanho), foto_atualizada_em = NOW(),
         image_timestamp = COALESCE(NULLIF(VALUES(image_timestamp), 0), image_timestamp),
         atualizado_em = NOW()`,
      [idDispositivo, f.deviceUserId, f.image, f.mime || 'image/jpeg',
        f.timestamp ?? null, f.sha256 || null, f.tamanho ?? null, f.timestamp ?? null]
    );
    gravadas++;
  }
  return gravadas;
}

export async function listarMarcacoes(pool, {
  idDispositivo = null, documento = null, dataInicio = null, dataFim = null, limite = 1000,
} = {}) {
  let sql = `SELECT m.id, m.id_dispositivo, m.device_user_id, m.documento, m.nsr,
                    m.data_hora, m.data_hora_utc, m.fuso, m.tipo_registro,
                    m.origem, m.criado_em,
                    u.registration AS usuario_registration,
                    u.nome AS usuario_nome,
                    u.cpf AS usuario_cpf,
                    v.id_pessoa
               FROM idface_marcacoes m
               LEFT JOIN idface_usuarios u
                 ON u.id_dispositivo = m.id_dispositivo
                AND u.device_user_id = m.device_user_id
               LEFT JOIN idface_vinculos v
                 ON v.id_dispositivo = m.id_dispositivo
                AND v.device_user_id = m.device_user_id
                AND v.valid_to IS NULL
              WHERE 1=1`;
  const params = [];
  if (idDispositivo) { sql += ' AND m.id_dispositivo = ?'; params.push(idDispositivo); }
  if (documento) { sql += ' AND m.documento = ?'; params.push(documento); }
  if (dataInicio) { sql += ' AND m.data_hora >= ?'; params.push(dataInicio); }
  if (dataFim) { sql += ' AND m.data_hora <= ?'; params.push(dataFim); }
  sql += ' ORDER BY m.data_hora ASC, m.nsr ASC LIMIT ?';
  params.push(Math.min(Number(limite) || 1000, 5000));
  const [rows] = await pool.query(sql, params);
  return rows;
}

const CAMPOS_USUARIO = `u.id, u.id_dispositivo, u.device_user_id, u.registration, u.nome, u.cpf,
  u.image_timestamp, u.last_access, u.user_type_id, u.begin_time, u.end_time,
  u.foto_mime, u.foto_timestamp, u.foto_sha256, u.foto_tamanho,
  u.foto_atualizada_em, u.atualizado_em, (u.foto IS NOT NULL) AS tem_foto`;

export async function listarUsuarios(pool, idDispositivo, { comFoto = false } = {}) {
  const campos = comFoto ? `${CAMPOS_USUARIO}, u.foto` : CAMPOS_USUARIO;
  const [rows] = await pool.query(
    `SELECT ${campos} FROM idface_usuarios u
      WHERE u.id_dispositivo = ? ORDER BY u.nome ASC`,
    [Number(idDispositivo)]
  );
  return rows;
}

// Leitura consolidada para o sistema de pontos: todos os usuarios (ou de um
// dispositivo) com metadados de CPF/PIS e da foto/face. `comFoto` traz o
// base64 junto; o binario fica em `buscarFotoUsuario`.
export async function listarUsuariosTodos(pool, {
  idDispositivo = null, documento = null, comFoto = false, limite = 1000,
} = {}) {
  const campos = comFoto
    ? `${CAMPOS_USUARIO}, u.foto`
    : CAMPOS_USUARIO;
  let sql = `SELECT ${campos},
                    d.serial AS dispositivo_serial, d.nome AS dispositivo_nome,
                    d.portaria AS dispositivo_portaria,
                    d.id_Empregador, e.RazaoSocial AS empregador, e.CNPJ_CPF AS empregador_doc
               FROM idface_usuarios u
               JOIN idface_dispositivos d ON d.id = u.id_dispositivo
               LEFT JOIN empregadores e ON e.id_Empregador = d.id_Empregador
              WHERE 1=1`;
  const params = [];
  if (idDispositivo) { sql += ' AND u.id_dispositivo = ?'; params.push(Number(idDispositivo)); }
  if (documento) {
    const doc = soDigitos(documento);
    sql += ' AND (u.cpf = ? OR u.registration = ? OR CAST(u.device_user_id AS CHAR) = ?)';
    params.push(doc, doc, doc);
  }
  sql += ' ORDER BY d.id, u.nome LIMIT ?';
  params.push(Math.min(Number(limite) || 1000, 5000));
  const [rows] = await pool.query(sql, params);
  return rows;
}

export async function buscarFotoUsuario(pool, idDispositivo, deviceUserId) {
  const [rows] = await pool.query(
    `SELECT u.id_dispositivo, u.device_user_id, u.nome, u.cpf, u.registration,
            u.foto, u.foto_mime, u.foto_timestamp, u.foto_sha256, u.foto_tamanho,
            d.serial AS dispositivo_serial
       FROM idface_usuarios u
       JOIN idface_dispositivos d ON d.id = u.id_dispositivo
      WHERE u.id_dispositivo = ? AND u.device_user_id = ? AND u.foto IS NOT NULL
      LIMIT 1`,
    [Number(idDispositivo), Number(deviceUserId)]
  );
  return rows[0] || null;
}

// Vinculo versionado. Fecha o vigente do mesmo device_user_id e abre o novo.
export async function vincularUsuario(pool, {
  idDispositivo, deviceUserId, idPessoa = null, documento = null, origem = 'manual',
} = {}) {
  await pool.query(
    `UPDATE idface_vinculos SET valid_to = NOW()
      WHERE id_dispositivo = ? AND device_user_id = ? AND valid_to IS NULL`,
    [Number(idDispositivo), Number(deviceUserId)]
  );
  const [res] = await pool.query(
    `INSERT INTO idface_vinculos
      (id_dispositivo, device_user_id, id_pessoa, documento, valid_from, origem)
     VALUES (?,?,?,?,NOW(),?)`,
    [Number(idDispositivo), Number(deviceUserId), idPessoa, documento, origem]
  );
  const [rows] = await pool.query('SELECT * FROM idface_vinculos WHERE id = ?', [res.insertId]);
  return rows[0];
}

// Liga automaticamente os usuarios do iDFace aos funcionarios do iZCloud
// (mesmo CPF ou PIS/registration, ou users.id = PIS). So cria vinculo novo
// quando muda; mantem o historico versionado em idface_vinculos.
export async function sincronizarVinculos(pool, idDispositivo) {
  try {
    const n = Number(idDispositivo);
    const [devRows] = await pool.query(
      'SELECT id, id_Empregador FROM idface_dispositivos WHERE id = ?', [n]
    );
    const dev = Array.isArray(devRows) ? devRows[0] : null;
    const emp = Number(dev?.id_Empregador || 0);
    const [userRows] = await pool.query(
      'SELECT device_user_id, registration, cpf FROM idface_usuarios WHERE id_dispositivo = ?', [n]
    );
    if (!Array.isArray(userRows) || !userRows.length) return 0;
    const [pRows] = emp
      ? await pool.query(
        'SELECT id_pessoa, PIS, CPF FROM pessoas WHERE ExcluidoDefinitivo = 0 AND id_Empregador = ?', [emp]
      )
      : await pool.query('SELECT id_pessoa, PIS, CPF FROM pessoas WHERE ExcluidoDefinitivo = 0');
    if (!Array.isArray(pRows) || !pRows.length) return 0;
    const porDoc = new Map();
    for (const p of pRows) {
      for (const d of [soDigitos(p.CPF), soDigitos(p.PIS)]) {
        if (d && d.length > 6 && !porDoc.has(d)) porDoc.set(d, Number(p.id_pessoa));
      }
    }
    const [vRows] = await pool.query(
      'SELECT device_user_id, id_pessoa, documento FROM idface_vinculos WHERE id_dispositivo = ? AND valid_to IS NULL', [n]
    );
    const ativos = new Map((Array.isArray(vRows) ? vRows : []).map((v) => [Number(v.device_user_id), v]));
    let criados = 0;
    for (const u of userRows) {
      const cpf = soDigitos(u.cpf);
      const reg = soDigitos(u.registration);
      const duid = String(u.device_user_id);
      const idPessoa = (cpf && porDoc.get(cpf)) || (reg && porDoc.get(reg)) || porDoc.get(duid);
      if (!idPessoa) continue;
      const doc = cpf || reg || null;
      const atual = ativos.get(Number(u.device_user_id));
      if (atual && Number(atual.id_pessoa) === Number(idPessoa)
          && String(atual.documento || '') === String(doc || '')) continue;
      await vincularUsuario(pool, {
        idDispositivo: n, deviceUserId: u.device_user_id, idPessoa,
        documento: doc, origem: 'sync',
      });
      criados++;
    }
    return criados;
  } catch { return 0; }
}

export async function listarVinculos(pool, idDispositivo) {
  const [rows] = await pool.query(
    `SELECT * FROM idface_vinculos WHERE id_dispositivo = ? ORDER BY valid_from DESC`,
    [Number(idDispositivo)]
  );
  return rows;
}

// Exclusao definitiva: apaga o aparelho e TODOS os dados vinculados a ele
// (marcacoes, usuarios/faces, vinculos, comandos, resultados e arquivos AFD).
export async function excluirDispositivo(pool, id) {
  const n = Number(id);
  const disp = await buscarDispositivo(pool, n);
  if (!disp) return null;
  const removidos = {};
  for (const tabela of [
    'idface_resultados', 'idface_comandos', 'idface_vinculos',
    'idface_usuarios', 'idface_marcacoes', 'afd_arquivos',
  ]) {
    const [r] = await pool.query(`DELETE FROM ${tabela} WHERE id_dispositivo = ?`, [n]);
    removidos[tabela] = Number(r?.affectedRows || 0);
  }
  await pool.query('DELETE FROM idface_dispositivos WHERE id = ?', [n]);
  return { ok: true, id: n, removidos };
}

// Compara a lista de fotos do equipamento com o que ja esta no tenant e
// enfileira `user_get_image_list` apenas para quem mudou (em lotes pequenos,
// para nao estourar o tamanho de resposta do push).
export async function enfileirarFotosPendentes(pool, idDispositivo, imageInfo = []) {
  if (!imageInfo.length) return 0;
  let atuais = [];
  try {
    const [rows] = await pool.query(
      `SELECT device_user_id, foto_timestamp, image_timestamp,
              (foto IS NOT NULL) AS tem_foto
         FROM idface_usuarios WHERE id_dispositivo = ?`, [Number(idDispositivo)]
    );
    atuais = rows || [];
  } catch { atuais = []; }
  const porId = new Map(atuais.map((r) => [Number(r.device_user_id), r]));
  const pendentes = [];
  for (const info of imageInfo) {
    const id = Number(info.deviceUserId);
    if (!Number.isFinite(id) || !(Number(info.timestamp) > 0)) continue;
    const atual = porId.get(id);
    if (atual && Number(atual.tem_foto) === 1
        && Number(atual.foto_timestamp || 0) === Number(info.timestamp)) continue;
    pendentes.push(id);
  }
  let comandos = 0;
  for (let i = 0; i < pendentes.length; i += FOTO_LOTE) {
    const lote = pendentes.slice(i, i + FOTO_LOTE);
    await enfileirarComando(pool, idDispositivo, {
      endpoint: 'user_get_image_list', body: { user_ids: lote },
    });
    comandos++;
  }
  return comandos;
}

// Processa o `/result` de acordo com o comando que estava pendente. Devolve um
// resumo para a rota e para os logs. `salvarArquivo` e' injetado para nao
// acoplar este modulo ao afdStore (e ao filesystem nos testes).
export async function processarResultado(pool, {
  schema, dispositivo, comando, endpoint, response, erro, salvarArquivo,
} = {}) {
  const resumo = {
    endpoint, marcacoes: 0, usuarios: 0, fotos: 0, fotos_enfileiradas: 0, vinculos: 0,
    arquivo: null, sistema: false,
  };
  if (erro) {
    try {
      await pool.query('UPDATE idface_dispositivos SET ultimo_erro = ? WHERE id = ?',
        [String(erro).slice(0, 255), dispositivo.id]);
    } catch { /* auditoria nao pode derrubar o /result */ }
    return resumo;
  }

  const cmdBody = comando && typeof comando.body === 'string'
    ? safeJson(comando.body) : (comando?.body || {});

  if (endpoint === 'export_afd') {
    const texto = typeof response === 'string' ? response : (response?.afd || response?.raw || '');
    const primeira = String(texto).split(/\r?\n/).find((l) => l[9] === '3');
    const formato = (comando?.query_string === 'mode=671' || (primeira && primeira[14] === '-'))
      ? '671' : '595';
    const marcacoes = parseAfdIdface(texto);
    resumo.marcacoes = await salvarMarcacoes(pool, dispositivo.id, marcacoes);
    if (salvarArquivo && texto) {
      const nsrs = marcacoes.map((m) => m.nsr).filter(Number.isFinite);
      resumo.arquivo = await salvarArquivo({
        schema,
        origem: 'idface',
        formato,
        serial: dispositivo.serial,
        idDispositivo: dispositivo.id,
        texto,
        nsrInicial: nsrs.length ? Math.min(...nsrs) : null,
        nsrFinal: nsrs.length ? Math.max(...nsrs) : null,
      });
    }
    return resumo;
  }

  if (endpoint === 'load_objects') {
    const object = cmdBody?.object;
    if (object === 'access_logs') {
      resumo.marcacoes = await salvarMarcacoes(
        pool, dispositivo.id, parseAccessLogs(response)
      );
    } else if (object === 'users') {
      resumo.usuarios = await salvarUsuarios(
        pool, dispositivo.id, parseUsuarios(response)
      );
      resumo.vinculos = await sincronizarVinculos(pool, dispositivo.id);
    } else if (object === 'c_users') {
      // O CPF fica em c_users no iDFace. Upsert direto: o comando de c_users
      // pode chegar antes do snapshot de users.
      const obj = typeof response === 'string' ? safeJson(response) : response;
      for (const c of (obj?.c_users || [])) {
        if (c?.user_id == null) continue;
        await pool.query(
          `INSERT INTO idface_usuarios
            (id_dispositivo, device_user_id, cpf, atualizado_em)
           VALUES (?,?,?,NOW())
           ON DUPLICATE KEY UPDATE cpf = VALUES(cpf), atualizado_em = NOW()`,
          [dispositivo.id, Number(c.user_id), c.cpf || null]
        );
      }
      resumo.vinculos = await sincronizarVinculos(pool, dispositivo.id);
    }
    return resumo;
  }

  if (endpoint === 'user_list_images') {
    const info = parseImageInfo(response);
    resumo.fotos_enfileiradas = await enfileirarFotosPendentes(pool, dispositivo.id, info);
    return resumo;
  }

  if (endpoint === 'user_get_image_list') {
    const fotos = parseUserImages(response);
    resumo.fotos = await salvarFotosUsuarios(pool, dispositivo.id, fotos);
    return resumo;
  }

  if (endpoint === 'user_get_image') {
    // Resposta single: { timestamp, image } (o user_id vem no comando).
    let userId = cmdBody?.user_id ?? cmdBody?.userId ?? null;
    if (userId == null && comando?.query_string) {
      const qs = new URLSearchParams(String(comando.query_string));
      userId = qs.get('user_id');
    }
    const obj = typeof response === 'string' ? safeJson(response) : response;
    const fotos = parseUserImages({ ...(obj || {}), user_id: userId != null ? Number(userId) : obj?.user_id });
    resumo.fotos = await salvarFotosUsuarios(pool, dispositivo.id, fotos);
    return resumo;
  }

  if (endpoint === 'system_information' || endpoint === 'get_system_info') {
    const info = typeof response === 'string' ? safeJson(response) : response;
    if (info) {
      await pool.query(
        `UPDATE idface_dispositivos
            SET serial = COALESCE(?, serial),
                device_id = COALESCE(?, device_id),
                idcloud_code = COALESCE(?, idcloud_code),
                firmware = COALESCE(?, firmware),
                modelo = COALESCE(?, modelo),
                ultimo_erro = NULL
          WHERE id = ?`,
        [info.serial || null, info.device_id || null,
          info.iDCloud_code || info.idcloud_code || null,
          info.version || null, info.device_name || info.model || null, dispositivo.id]
      );
      resumo.sistema = true;
    }
    return resumo;
  }

  return resumo;
}
