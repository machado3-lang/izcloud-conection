// idcloudServer.js - o lado do servidor do canal iDCloud.
//
// COMO FUNCIONA (medido no REP, ver docs/PROTOCOLOS.md secao 12):
//   1. o REP abre uma conexao TLS na 443 contra o IP configurado em txtIPCloud
//   2. o REP NAO envia nada: ele espera o servidor falar
//   3. o servidor manda  POST /<comando>.fcgi  com JSON e o REP responde JSON
//   4. a sessao sai de  POST /login.fcgi  nessa mesma conexao
//   5. get_afd.fcgi devolve o AFD como application/octet-stream
//
// Ou seja: e' a API FCGI de sempre (repClient.js), so que invertida - aqui o
// servidor e' o cliente HTTP do FCGI.
//
// POR QUE A TRAVA DE SERIE E' OBRIGATORIA
// O REP nao se apresenta: ele abre o socket e fica mudo. Logo nao ha como ele
// provar quem e, e um login.fcgi com admin/admin funciona por qualquer um que
// chegue na porta. A mitigacao e' verificar o nSerie logo na primeira mensagem e
// derrubar a conexao se nao for o REP esperado daquele vagao. A sessao nunca sai
// da conexao que a originou.
import tls from 'tls';
import { parseAFD, detectarTipo } from './afd.js';
import { salvarArquivoAfd } from './afdStore.js';
import { IdCloudClient } from './idcloud.js';
import { montarPayloadUsuarios, mapearUsuario, montarCompanyPayload } from './repClient.js';
import { getTenantPool, registrarConexaoRep, registrarColetaRep, estadoColetaRep, buscarRepPorSerial } from './core.js';
import { importarDoRep, documentoValido } from './importarRep.js';

const log = (...a) => console.log('[idcloud]', ...a);

// Comandos FCGI que o firmware aceita (lista extraida do binario).
export const COMANDOS = new Set([
  'login', 'logout', 'change_login',
  'get_about', 'get_info', 'get_public_key', 'get_afd',
  'get_configuration', 'set_configuration', 'get_idcloud', 'set_idcloud',
  'get_system_configuration', 'get_system_date_time', 'set_system_date_time',
  'get_system_daylight_saving_time', 'set_system_daylight_saving_time',
  'get_system_network', 'set_system_network', 'get_system_information',
  'set_coil_paper', 'get_coil_paper', 'set_identification_type', 'set_ticket_size',
  'set_animation_screen', 'set_buzzer_beep',
  'load_users', 'add_users', 'update_users', 'remove_users', 'remove_admins', 'remove_templates',
  'load_company', 'edit_company',
]);

// Uma "vaga": qual REP esta autorizado a usar a proxima conexao. A vaga precisa
// carregar o SCHEMA do tenant e o SERIAL: a conexao chega so com o nSerie, e sem
// isso a coleta nao sabe em qual banco gravar (antes ela usava o serial como se
// fosse o nome do schema).
const vagas = new Map();   // id_reps -> { id_reps, schema, serial, passcode, ate }

export function reservarVaga(id_reps, minutos = 30, { schema = null, serial = null, passcode = null } = {}) {
  const ate = Date.now() + minutos * 60 * 1000;
  vagas.set(String(id_reps), {
    id_reps: Number(id_reps) || 0,
    schema: schema || null,
    serial: serial ? String(serial) : null,
    passcode: passcode || null,
    ate,
  });
  // O proprio REP pode reconectar varias vezes; a vaga vale para a janela toda.
  if (vagas.size > 200) for (const [k, v] of vagas) if (v.ate < Date.now()) vagas.delete(k);
  return ate;
}

// Usado pelos testes e por um restart controlado.
export function limparVagas() { vagas.clear(); }

// Vaga exata (serial) tem prioridade; uma vaga sem serial serve para qualquer
// aparelho. `agora` existe para testar expiracao sem esperar.
export function vagaPara(nSerie, agora = Date.now()) {
  const alvo = String(nSerie || '');
  let generica = null;
  for (const [id, v] of vagas) {
    if (v.ate <= agora) { vagas.delete(id); continue; }
    if (v.serial) {
      if (v.serial === alvo) return v;
    } else if (!generica) {
      generica = v;
    }
  }
  return generica;
}

// Resolve a vaga de uma conexao. Se nao houver reserva manual, aceita
// automaticamente o REP cujo serial ja esta cadastrado em alguma empresa ativa.
// `IDCLOUD_AUTOACEITE=false` volta ao modelo antigo (so reserva manual).
async function resolverVaga(nSerie) {
  const vaga = vagaPara(nSerie);
  if (vaga && vaga.schema) return vaga;

  const auto = /^(1|true|sim)$/i.test(String(process.env.IDCLOUD_AUTOACEITE ?? 'true'));
  if (!auto) return vaga;

  let achado = null;
  try { achado = await buscarRepPorSerial(nSerie); }
  catch (e) { log(`busca do serial ${nSerie} falhou: ${e.message}`); }
  if (!achado) return vaga;

  // Uma vaga generica (sem schema) pode ser completada pelo serial cadastrado.
  if (vaga) return Object.assign(vaga, achado, { ate: vaga.ate });
  log(`REP ${nSerie} reconhecido automaticamente em ${achado.schema}`);
  return { ...achado, ate: Date.now() + 60 * 1000 };
}

// Decodifica um corpo HTTP em Transfer-Encoding: chunked.
// Retorna { completo:false } enquanto o ultimo chunk nao chegou.
function fimLinha(buf, pos) {
  const rn = buf.indexOf('\r\n', pos);
  const n = buf.indexOf('\n', pos);
  if (rn < 0 && n < 0) return null;
  if (rn >= 0 && (n < 0 || rn <= n)) return { fim: rn, salto: 2 };
  return { fim: n, salto: 1 };
}

export function decodificarChunked(buf) {
  let pos = 0;
  const partes = [];
  while (true) {
    const l = fimLinha(buf, pos);
    if (!l) return { completo: false };
    const linha = buf.subarray(pos, l.fim).toString('latin1').trim();
    const tam = parseInt(linha.split(';')[0], 16);
    if (!Number.isFinite(tam)) return { completo: false };
    pos = l.fim + l.salto;
    if (tam === 0) {
      // Fim dos chunks. Pode haver trailer (ou so a linha vazia final).
      const t = fimLinha(buf, pos);
      if (!t) return { completo: false };
      return {
        completo: true,
        texto: Buffer.concat(partes).toString('utf-8'),
        consumido: t.fim + t.salto,
      };
    }
    if (buf.length < pos + tam) return { completo: false };
    partes.push(buf.subarray(pos, pos + tam));
    pos += tam;
    const l2 = fimLinha(buf, pos);
    if (!l2) return { completo: false };
    pos = l2.fim + l2.salto;
  }
}

// Cliente FCGI que fala com um REP por uma conexao TLS ja aberta.
export class SessaoRep {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    // Slot unico de pendencia. Os comandos sao sempre sequenciais (um por vez,
    // aguardando a resposta), entao um mapa com id nao traria ganho nenhum --
    // so uma chance a mais de bug de ordenacao.
    this.pendente = null;
    this.primeira = true;
    this.session = null;
    this.nSerie = null;
    // Resposta delimitada por Connection: close (sem Content-Length/chunked):
    // guarda o inicio do corpo e resolve quando o socket fechar.
    this.aguardandoClose = null;
    socket.on('data', (d) => this._chegou(d));
    socket.on('close', () => this._fechou());
    socket.on('error', (e) => this._falhou(e.message));
  }

  _fechou() {
    if (this.aguardandoClose) {
      const { p, cab, inicio } = this.aguardandoClose;
      this.aguardandoClose = null;
      clearTimeout(p.timer);
      const corpo = this.buffer.subarray(inicio).toString('utf-8');
      const status = Number((/HTTP\/1\.\d\s+(\d+)/.exec(cab) || [])[1] || 0);
      let dados = null, binario = null;
      try { dados = JSON.parse(corpo); } catch { binario = corpo; }
      if (status >= 400) {
        p.rej(new Error((dados && dados.error) || `HTTP ${status}`));
        return;
      }
      p.res({ dados, binario, status, cabecalho: cab });
      return;
    }
    this._falhou('REP fechou a conexao');
  }

  _falhou(motivo) {
    if (this.pendente) { this.pendente.rej(new Error(motivo)); this.pendente = null; }
  }

  _chegou(d) {
    this.buffer = Buffer.concat([this.buffer, d]);
    // Corpo delimitado por close: so acumula ate o socket fechar.
    if (this.aguardandoClose) return;
    while (this.buffer.length) {
      // O REP mistura \n e \r\n nos headers (medido na captura), entao aceito os
      // dois terminadores. Sem isso a resposta nunca "fecha" e tudo da timeout.
      let fim = this.buffer.indexOf('\r\n\r\n');
      let salto = 4;
      if (fim < 0) { fim = this.buffer.indexOf('\n\n'); salto = 2; }
      if (fim < 0) break;
      const cab = this.buffer.subarray(0, fim).toString('latin1');
      const chunked = /transfer-encoding:\s*chunked/i.test(cab);
      const m = /content-length:\s*(\d+)/i.exec(cab);
      const total = Number(m ? m[1] : 0);

      // Sem Content-Length e sem chunked: o corpo vai ate o close.
      if (!m && !chunked) {
        const p = this.pendente;
        if (!p) { this.buffer = Buffer.alloc(0); break; }
        this.pendente = null;
        this.aguardandoClose = { p, cab, inicio: fim + salto };
        return;
      }

      let corpo;
      let consumir;
      if (chunked) {
        const dec = decodificarChunked(this.buffer.subarray(fim + salto));
        if (!dec.completo) break;
        corpo = dec.texto;
        consumir = fim + salto + dec.consumido;
      } else {
        if (this.buffer.length < fim + salto + total) break;
        corpo = this.buffer.subarray(fim + salto, fim + salto + total).toString('utf-8');
        consumir = fim + salto + total;
      }
      this.buffer = this.buffer.subarray(consumir);
      const status = Number((/HTTP\/1\.\d\s+(\d+)/.exec(cab) || [])[1] || 0);
      const p = this.pendente;
      if (!p) continue;                       // resposta sem pedido: descarta
      this.pendente = null;
      clearTimeout(p.timer);
      let dados = null, binario = null;
      try { dados = JSON.parse(corpo); } catch { binario = corpo; }
      if (status >= 400) { p.rej(new Error((dados && dados.error) || `HTTP ${status}`)); continue; }
      p.res({ dados, binario, status, cabecalho: cab });
    }
  }

  pedir(comando, corpo = {}, { binario = false } = {}) {
    if (this.socket.destroyed) return Promise.reject(new Error('conexao fechada'));
    if (this.pendente) return Promise.reject(new Error('comando anterior ainda em andamento'));
    const cmd = String(comando);
    const qsIdx = cmd.indexOf('?');
    const base = qsIdx >= 0 ? cmd.slice(0, qsIdx) : cmd;
    const path = qsIdx >= 0 ? `/${base}.fcgi${cmd.slice(qsIdx)}` : `/${base}.fcgi`;
    if (!COMANDOS.has(base)) return Promise.reject(new Error(`comando nao permitido: ${base}`));
    const b = Buffer.from(JSON.stringify(corpo), 'utf-8');
    const req = Buffer.from(
      `POST ${path} HTTP/1.1\r\nHost: idcloud\r\nUser-Agent: iZCloud/1.0\r\n` +
      `Accept: */*\r\nContent-Type: application/json\r\n` +
      `Content-Length: ${b.length}\r\nConnection: keep-alive\r\n\r\n`, 'latin1');
    return new Promise((res, rej) => {
      // get_afd pode devolver o arquivo inteiro (dezenas de milhares de linhas);
      // load_users com templates tambem pode passar de centenas de KB.
      const ms = base === 'get_afd' ? 120000 : (base === 'load_users' ? 60000 : 30000);
      const timer = setTimeout(() => { this.pendente = null; rej(new Error(`${comando}: timeout`)); }, ms);
      timer.unref?.();
      this.pendente = { res, rej, timer };
      const escrever = () => {
        if (this.pendente?.timer !== timer) return;   // ja expirou/cancelou
        try { this.socket.write(Buffer.concat([req, b])); }
        catch (e) { this.pendente = null; clearTimeout(timer); rej(e); }
      };
      // O REP precisa de alguns segundos depois do handshake antes de aceitar
      // o primeiro comando: mandando na hora ele ignora e a resposta nunca vem.
      // Medido em 19/12/2026: o REP mostra "IDCLOUD CONECTADO" com 3-4 s e o
      // login enviado em 500 ms voltava timeout. Padrao 5 s, ajustavel por env.
      const primeiroMs = Math.max(Number(process.env.IDCLOUD_FIRST_DELAY_MS || 5000), 0);
      if (this.primeira) { this.primeira = false; setTimeout(escrever, primeiroMs); }
      else escrever();
    });
  }
}

export async function atenderConexao(socket) {
  const rep = new SessaoRep(socket);
  try {
    // 1) Neste firmware (v1048) `get_about` EXIGE sessao: sem `session` ele
    // responde 401. O canal antigo chamava get_about antes do login e por isso
    // nunca identificava o REP. O login tem de vir primeiro.
    //
    // Limitacao de protocolo: o REP nao se apresenta; a senha do web server e'
    // enviada antes de sabermos o serial. Use uma senha forte (REP_ADMIN_SENHA)
    // e restrinja ao maximo quem alcanca a 443.
    const senhaAdmin = process.env.REP_ADMIN_SENHA || 'admin';
    const login = await rep.pedir('login', { login: 'admin', password: senhaAdmin });
    rep.session = login.dados?.session || null;
    if (!rep.session) throw new Error('login sem session');

    // 2) agora sim: qual REP e' esse?
    const about = await rep.pedir('get_about', { session: rep.session });
    const nSerie = String(about.dados?.nSerie || '');
    rep.nSerie = nSerie;
    if (!nSerie) throw new Error('REP nao devolveu nSerie');

    const vaga = await resolverVaga(nSerie);
    if (!vaga) {
      log(`conexao de ${nSerie} RECUSADA: REP nao cadastrado e nenhuma vaga reservada`);
      socket.end();
      return null;
    }
    log(`REP ${nSerie} conectado (id_reps=${vaga.id_reps} schema=${vaga.schema || '-'})`);

    // 3) estado do aparelho
    const info = await rep.pedir('get_system_information', { session: rep.session });
    log(`REP ${nSerie}: ${info.dados?.user_count} usuarios, NSR ${info.dados?.last_nsr}`);
    // Mantem no cadastro do equipamento a quantidade real da memoria do REP
    // (inclui os usuarios com PIS/CPF curto que nao viram funcionarios).
    try {
      await getTenantPool(vaga.schema).query(
        'UPDATE equipamentos SET qtdePessoas = ?, qtdeDigitais = ? WHERE id_Equipamento = ?',
        [info.dados?.user_count ?? null, info.dados?.template_count ?? null, vaga.id_reps]
      );
    } catch { /* nao impede a conexao */ }

    return { rep, id_reps: vaga.id_reps, schema: vaga.schema, sobre: about.dados, info: info.dados };
  } catch (e) {
    log(`conexao recusada: ${e.message}`);
    socket.end();
    return null;
  }
}

// Baixa o AFD do REP, sem tocar no banco. Separado da gravacao de proposito:
// da para exercitar o canal inteiro numa maquina sem MySQL.
//
// Teto que o REP aceita em `limit`. Acima disso ele responde
// "'limit' máximo é 1000" — medido no aparelho.
export const LIMITE_AFD_MAX = 1000;

// O QUE MUDOU AQUI (04/11/2026):
// A documentacao concluiu que o REP "nao pagina" e que so daria para ver as
// primeiras 1000 linhas. Mas o README §9 registra 38.523 linhas baixadas pelo
// `repClient.baixarAfd`, que NAO envia `limit`. A hipotese mais forte e' que
// omitir o campo devolve o arquivo inteiro; o canal estava se limitando sozinho.
//
// Padrao: NAO envia `limit` (arquivo inteiro). `IDCLOUD_AFD_LIMIT` permite
// voltar ao comportamento antigo (ex.: 1000) sem alterar codigo.
function limiteAfdPadrao() {
  const n = Number(process.env.IDCLOUD_AFD_LIMIT ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.min(n, LIMITE_AFD_MAX) : 0;
}

export async function baixarAfd(ctx, { limite = undefined, offset = 0 } = {}) {
  const lim = limite === undefined
    ? limiteAfdPadrao()
    : Math.min(Math.max(Number(limite) || 0, 0), LIMITE_AFD_MAX);
  const corpo = { session: ctx.rep.session };
  if (Number(offset) > 0) corpo.offset = Number(offset);
  if (lim > 0) corpo.limit = lim;
  const r = await ctx.rep.pedir('get_afd', corpo, { binario: true });

  // O REP pode devolver o AFD de duas formas:
  //   - texto puro (application/octet-stream) -> r.binario
  //   - JSON {"afd":"..."} ou {"raw":"..."}   -> r.dados.afd/r.dados.raw
  // O `repClient` ja aceitava as duas; o canal so olhava r.binario e por isso
  // gravava 0 batidas em firmware que responde JSON.
  const texto = String(r.binario || r.dados?.afd || r.dados?.raw || '').trim();
  if (!texto) {
    const erro = r.dados?.error || r.dados?.erro;
    if (erro) throw new Error(`get_afd: ${erro}`);
    log(`get_afd de ${ctx.rep.nSerie}: resposta vazia` +
      (r.dados ? ` (${JSON.stringify(r.dados).slice(0, 200)})` : ' (sem corpo)') +
      (r.cabecalho ? ` [${String(r.cabecalho).replace(/\s+/g, ' ').slice(0, 300)}]` : ''));
    return { texto: '', batidas: 0, linhas: 0, ultimoNsr: null, paginas: 0, truncado: false };
  }
  const linhas = texto.split(/\r?\n/).filter((l) => l.trim());
  const { registros } = parseAFD(texto);
  return {
    texto,
    linhas: linhas.length,
    batidas: registros.length,
    ultimoNsr: registros.at(-1)?.nsr ?? null,
    paginas: 1,
    // So da para afirmar que truncou quando NOS limitamos a janela.
    truncado: lim > 0 && linhas.length >= lim,
    limite: lim || null,
  };
}

// Baixa o AFD e grava no tenant. Devolve quantas batidas entraram.
export async function sincronizarAfd(ctx, opcoes = {}) {
  const { texto, batidas, ultimoNsr } = await baixarAfd(ctx, opcoes);
  if (!texto) {
    log(`AFD de ${ctx.rep.nSerie}: vazio`);
    return { batidas: 0, motivo: 'AFD vazio' };
  }
  const client = new IdCloudClient(getTenantPool(ctx.schema));
  const novas = await client.salvarAfd(ctx.rep.nSerie, texto.split(/\r?\n/));
  log(`AFD de ${ctx.rep.nSerie}: ${batidas} batidas, ${novas} gravadas`);
  return { batidas, novas, ultimoNsr };
}

// Le os funcionarios do REP. O mapeamento para o schema do tenant fica a
// cargo de quem chamar: aqui devolvemos o cru, sem inventar campo.
export async function lerFuncionarios(ctx, { limite = 100, offset = 0, templates = false } = {}) {
  const corpo = { session: ctx.rep.session, limit: limite, offset };
  if (templates) corpo.templates = true;
  const r = await ctx.rep.pedir('load_users', corpo);
  return r.dados?.users || [];
}

export async function lerEmpresa(ctx) {
  const r = await ctx.rep.pedir('load_company', { session: ctx.rep.session });
  return r.dados?.company || null;
}

// Envia o empregador do cloud para a memoria do REP (comando `edit_company`,
// confirmado no firmware). So envia quando nunca enviou ou quando o cadastro do
// empregador mudou depois do ultimo envio; o botao "Enviar empresa" forca
// zerando EmpresaEnviadaEm. Se o cloud nao tiver o CPF do responsavel, le do
// proprio REP (load_company) para nao apagar o que ja esta gravado.
export async function sincronizarEmpresa(ctx) {
  const client = new IdCloudClient(getTenantPool(ctx.schema));
  const [[rep]] = await client.pool.query(
    `SELECT q.id_Equipamento, q.EmpresaEnviadaEm,
            e.id_Empregador, e.RazaoSocial, e.Local, e.CNPJ_CPF, e.CEI, e.CPF,
            e.ResponsavelCPF, e.DataAtualizacao
       FROM equipamentos q
       JOIN empregadores e ON e.id_Empregador = q.id_Empregador
      WHERE q.id_Equipamento = ?`, [ctx.id_reps]
  );
  if (!rep) return { enviado: false, motivo: 'sem empregador' };

  const enviadaEm = rep.EmpresaEnviadaEm ? new Date(rep.EmpresaEnviadaEm) : null;
  const alterada = rep.DataAtualizacao ? new Date(rep.DataAtualizacao) : null;
  const pendente = !enviadaEm || (alterada && alterada > enviadaEm);
  if (!pendente) return { enviado: false, motivo: 'sem alteracao' };

  let emp = rep;
  if (!emp.ResponsavelCPF) {
    try {
      const atual = await lerEmpresa(ctx);
      if (atual?.cpf) {
        emp = { ...emp, ResponsavelCPF: String(atual.cpf) };
        await client.pool.query(
          'UPDATE empregadores SET ResponsavelCPF = ? WHERE id_Empregador = ?',
          [String(atual.cpf), rep.id_Empregador]
        );
      }
    } catch { /* segue com CPF 0 */ }
  }

  const company = montarCompanyPayload({
    ...emp,
    tipo_documento: String(emp.CNPJ_CPF || '').replace(/\D/g, '').length === 11 ? 'CPF' : 'CNPJ',
  });
  await ctx.rep.pedir('edit_company', { session: ctx.rep.session, company });
  await client.pool.query(
    'UPDATE equipamentos SET EmpresaEnviadaEm = NOW() WHERE id_Equipamento = ?', [ctx.id_reps]
  );
  log(`empresa enviada ao ${ctx.rep.nSerie}: ${company.name || company.cpf_cnpj}`);
  return { enviado: true, company };
}

// Sincronizacao bidirecional de funcionarios na conexao do REP (canal iDCloud).
// REP -> nuvem: le load_users, importa/atualiza pessoas e templates, vincula
// ao REP e marca UltimoEnvio (o aparelho ja tem). Nuvem -> REP: envia
// add_users/update_users dos vinculos pendentes (nunca enviados ou alterados
// depois). Roda ANTES do get_afd, porque o get_afd fecha a conexao.
export async function sincronizarUsuarios(ctx) {
  const client = new IdCloudClient(getTenantPool(ctx.schema));
  const usuarios = [];
  for (let offset = 0, i = 0; i < 100; i++) {
    const pagina = await lerFuncionarios(ctx, { limite: 100, offset, templates: true });
    if (!pagina.length) break;
    usuarios.push(...pagina);
    offset += pagina.length;
    if (pagina.length < 100) break;
  }

  const [[rep]] = await client.pool.query(
    'SELECT id_Empregador, REPType FROM equipamentos WHERE id_Equipamento = ?', [ctx.id_reps]
  );
  const idEmp = rep?.id_Empregador || null;
  const portaria = String(rep?.REPType || '1510') === '671' ? '671' : '1510';
  const idField = portaria === '1510' ? 'pis' : 'cpf';

  // Nuvem -> REP primeiro. Se o cloud tem alteracao pendente de um funcionario
  // que ja existe no REP, ela precisa chegar antes de lermos o REP de volta;
  // senao a versao antiga do aparelho apagaria a alteracao da nuvem.
  const [pend] = await client.pool.query(
    `SELECT p.id_pessoa, p.PIS, p.CPF, p.Nome, p.Codigo, p.Senha, p.Matricula
       FROM equip_pessoa ep
       JOIN pessoas p ON p.id_pessoa = ep.id_Pessoa
      WHERE ep.id_Equipamento = ? AND p.ExcluidoDefinitivo = 0
        AND (ep.UltimoEnvio IS NULL OR p.DataAtualizacao > ep.UltimoEnvio)`,
    [ctx.id_reps]
  );

  let enviados = 0;
  const pushDocs = new Set();
  const infoPorDoc = new Map();
  for (const p of pend) {
    const doc = String((portaria === '1510' ? p.PIS : p.CPF) || '').replace(/\D/g, '');
    if (doc) infoPorDoc.set(doc, p);
  }
  if (pend.length) {
    const users = [];
    for (const pes of pend) {
      const u = {
        pis: pes.PIS, cpf: pes.CPF, name: pes.Nome,
        registration: pes.Matricula || pes.Codigo || 0,
        code: pes.Codigo || 0,
        password: pes.Senha || '1234',
      };
      const [tpl] = await client.pool.query(
        'SELECT tipo, indice, dados FROM templates WHERE id_pessoa = ?', [pes.id_pessoa]
      );
      u.templates = tpl.filter((t) => t.tipo === 'digital')
        .map((t) => ({ finger: t.indice, template: t.dados }));
      u.facial = tpl.filter((t) => t.tipo === 'face')
        .map((t) => ({ faceTemplate: t.dados }));
      users.push(u);
    }
    const payload = montarPayloadUsuarios(users, portaria);
    if (payload.length) {
      payload.forEach((p) => pushDocs.add(String(p[idField])));
      const noRep = new Set(usuarios.map((u) => String(u[idField] || '').replace(/\D/g, '')));
      const qs = portaria === '671' ? '?mode=671' : '';
      const novos = payload.filter((p) => !noRep.has(String(p[idField])));
      const atuais = payload.filter((p) => noRep.has(String(p[idField])));
      if (novos.length) await ctx.rep.pedir(`add_users${qs}`, { users: novos });
      if (atuais.length) {
        try {
          await ctx.rep.pedir(`update_users${qs}`, { users: atuais });
        } catch {
          // Alguns firmwares aceitam add_users como upsert.
          await ctx.rep.pedir(`add_users${qs}`, { users: atuais });
        }
      }
      await client.marcarEnviados(ctx.id_reps, pend.map((p) => p.id_pessoa));
      enviados = payload.length;
    }
  }

  // REP -> nuvem: importa/atualiza funcionarios e templates que estao no REP.
  // Quem acabou de ser enviado da nuvem (pushDocs) nao e' sobrescrito pela
  // versao antiga lida antes do push.
  let importados = 0;
  const snapshot = [];
  for (const u of usuarios) {
    const m = mapearUsuario(u);
    const valido = documentoValido(m.pis, m.cpf);
    const doc = String(m.pis || m.cpf || u.code || u.registration || u.name || '').replace(/\D/g, '')
      || String(u.name || '');
    if (!valido) {
      snapshot.push({
        documento: doc, nome: m.nome, codigo: m.codigo, matricula: m.matricula,
        valido: false, id_pessoa: null,
      });
      continue;
    }
    if (pushDocs.has(doc)) {
      const info = infoPorDoc.get(doc);
      snapshot.push({
        documento: doc, nome: info?.Nome || m.nome,
        codigo: info?.Codigo ?? m.codigo, matricula: info?.Matricula ?? m.matricula,
        valido: true, id_pessoa: info?.id_pessoa ?? null,
      });
      continue;
    }
    const idP = await client.importarPessoa({
      ...m, portaria: m.tipo || portaria, id_Empregador: idEmp,
    });
    await client.vincularEquipamento(idP, ctx.id_reps, { enviado: true });
    for (const t of (m.templates || [])) {
      await client.gravarTemplate(idP, t.tipo, t.indice, t.dados);
    }
    snapshot.push({
      documento: doc, nome: m.nome, codigo: m.codigo, matricula: m.matricula,
      valido: true, id_pessoa: idP,
    });
    importados++;
  }
  await client.substituirUsuariosRep(ctx.id_reps, snapshot);

  log(`sync usuarios de ${ctx.rep.nSerie}: ${usuarios.length} no REP, ` +
    `${importados} conferidos, ${enviados} enviados`);
  return { lidos: usuarios.length, importados, enviados };
}

// Coleta completa de uma conexao: baixa o AFD a partir do cursor, grava no
// tenant e atualiza o estado. E' o que roda quando o REP conecta.
export async function coletar(ctx, { limite = undefined } = {}) {
  const schema = ctx.schema;
  if (!schema) throw new Error('coleta sem schema de tenant (vaga incompleta)');
  await registrarConexaoRep(schema, { id_reps: ctx.id_reps, serial: ctx.rep.nSerie });
  try {
    const client = new IdCloudClient(getTenantPool(schema));

    // Primeiro contato: se o tenant ainda nao tem funcionarios, le a empresa e
    // os funcionarios que JA ESTAO na memoria do REP. Isso evita redigitar o
    // cadastro de um REP que chega pronto. Nao sobrescreve um tenant ja
    // povoado; para reimportar use POST /api/reps/:id/importar.
    const autoImport = /^(1|true|sim)$/i.test(String(process.env.IDCLOUD_IMPORTAR_AUTOMATICO ?? 'true'));
    if (autoImport) {
      const [p] = await client.pool.query('SELECT COUNT(*) AS n FROM pessoas');
      if (!Number(p[0]?.n || 0)) {
        try {
          const empresa = await lerEmpresa(ctx);
          const usuarios = [];
          for (let offset = 0, i = 0; i < 100; i++) {
            const pagina = await lerFuncionarios(ctx, { limite: 100, offset, templates: true });
            if (!pagina.length) break;
            usuarios.push(...pagina);
            offset += pagina.length;
            if (pagina.length < 100) break;
          }
          const imp = await importarDoRep({ client, idEquipamento: ctx.id_reps, empresa, usuarios });
          log(`importacao inicial de ${ctx.rep.nSerie}: ${imp.pessoas} funcionarios, ` +
              `${imp.templates} templates, ${imp.ignorados} ignorados`);
        } catch (e) {
          log(`importacao inicial falhou (a coleta continua): ${e.message}`);
        }
      }
    }

    // Empregador: envia ao REP quando cadastrado/alterado (ou forcado pelo
    // botao "Enviar empresa"). Antes do get_afd, que fecha a conexao.
    try {
      await sincronizarEmpresa(ctx);
    } catch (e) {
      log(`sync empresa falhou (a coleta continua): ${e.message}`);
    }

    // Sincronizacao bidirecional de funcionarios (antes do get_afd, que fecha
    // a conexao). Falha aqui nao pode impedir a coleta do AFD.
    try {
      const s = await sincronizarUsuarios(ctx);
      if (s.enviados) log(`coleta de ${ctx.rep.nSerie}: ${s.enviados} funcionario(s) enviados ao REP`);
    } catch (e) {
      log(`sync usuarios falhou (a coleta continua): ${e.message}`);
    }

    const est = await estadoColetaRep(schema, ctx.id_reps);
    const anterior = Number(est?.ultimo_nsr || 0);
    const { texto, batidas, ultimoNsr, truncado } = await baixarAfd(ctx, { limite, offset: 0 });
    if (!texto) {
      log(`coleta de ${ctx.rep.nSerie}: AFD vazio (0 batidas)`);
      await registrarColetaRep(schema, { id_reps: ctx.id_reps, batidas: 0, novas: 0 });
      return { batidas: 0, novas: 0, vazio: true };
    }
    // Idempotente por NSR. O `desdeNsr` evita reprocessar o arquivo inteiro:
    // no primeiro contato ele e' 0 (tudo entra); nas proximas, so o que avancou.
    // O UNIQUE(id_Equipamento, NSR) continua sendo a rede de seguranca.
    const novas = await client.salvarAfd(ctx.rep.nSerie, texto.split(/\r?\n/), { desdeNsr: anterior });

    // Guarda o AFD bruto (header + tipo 3 + trailer) para o cliente baixar
    // depois. So salva quando entrou NSR novo (ou no primeiro contato): sem
    // isso cada reconexao do REP gerava um arquivo identico (1,5 MB cada).
    // Nao pode derrubar a coleta: se o disco falhar, as batidas ja estao no banco.
    if (novas > 0 || anterior === 0) {
      try {
        const linhasAfd = texto.split(/\r?\n/).filter((l) => l.trim());
        const primeira = linhasAfd.find((l) => l[9] === '3');
        const formato = primeira ? detectarTipo(primeira) : '1510';
        const nsrs = linhasAfd.filter((l) => l[9] === '3')
          .map((l) => parseInt(l.substring(0, 9), 10)).filter(Number.isFinite);
        await salvarArquivoAfd(getTenantPool(schema), {
          schema,
          origem: 'idclass',
          formato: formato === '671' ? '671' : '595',
          serial: ctx.rep.nSerie,
          idEquipamento: ctx.id_reps,
          texto,
          nsrInicial: nsrs.length ? Math.min(...nsrs) : null,
          nsrFinal: nsrs.length ? Math.max(...nsrs) : null,
        });
      } catch (e) {
        log(`aviso: AFD bruto de ${ctx.rep.nSerie} nao foi salvo: ${e.message}`);
      }
    }

    const avancou = !ultimoNsr || !anterior || Number(ultimoNsr) > anterior;
    await registrarColetaRep(schema, { id_reps: ctx.id_reps, ultimoNsr, batidas, novas });
    log(`coleta de ${ctx.rep.nSerie}: ${batidas} batidas na janela, ${novas} novas` +
        (truncado ? ' (janela limitada: confira o historico completo)' : ''));
    return { batidas, novas, ultimoNsr, avancou, truncado };
  } catch (e) {
    await registrarColetaRep(schema, { id_reps: ctx.id_reps, erro: e.message });
    throw e;
  }
}

// `aoConectar` recebe o contexto autenticado e decide o que fazer com a
// conexao (baixar AFD, ler usuarios, ...). O socket fecha quando o callback
// termina - a sessao FCGI vale so enquanto a conexao estiver viva.
export function criarServidor({ cert, key, porta = 443, host, aoConectar = coletar }) {
  log(`atraso inicial do primeiro comando: ${process.env.IDCLOUD_FIRST_DELAY_MS || 5000}ms`);
  const servidor = tls.createServer({ cert, key, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' }, (s) => {
    s.setTimeout(120000, () => s.destroy());
    atenderConexao(s)
      .then(async (ctx) => {
        if (!ctx) return;
        if (aoConectar) await aoConectar(ctx);
      })
      .catch((e) => log('atendimento falhou:', e.message))
      .finally(() => s.end());
  });
  servidor.on('tlsClientError', (e) => log('TLS:', e.message));
  servidor.on('error', (e) => log('erro no servidor:', e.message));
  return new Promise((res, rej) => {
    servidor.once('error', rej);
    servidor.listen(porta, host, () => { log(`ouvindo ${host}:${porta}`); res(servidor); });
  });
}
