// criar_integracao.mjs - cria (ou rotaciona a credencial de) uma integracao
// no iZCloud usando uma conta ADMIN da plataforma.
//
// Uso:
//   node criar_integracao.mjs https://SEU_HOST login_admin senha_admin
//   node criar_integracao.mjs https://SEU_HOST login_admin senha_admin --slug=multicom_ponto --nome="Multicom Ponto"
//
// Sem argumentos, pergunta URL/login/senha.
// O client_secret aparece UMA vez; guarde no cofre/env do Multicom Ponto.
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

const rl = readline.createInterface({ input, output });
const perguntar = async (texto, padrao = '') => {
  const r = (await rl.question(texto)).trim();
  return r || padrao;
};

const args = process.argv.slice(2);
let BASE = (args.find((a) => /^https?:\/\//i.test(a)) || process.env.IZCLOUD_URL || '').replace(/\/+$/, '');
if (!BASE) BASE = (await perguntar('URL do iZCloud (ex.: https://izcloud-conection-production.up.railway.app): ')).replace(/\/+$/, '');
if (!BASE) { console.error('URL obrigatoria.'); process.exit(1); }

const getArg = (nome) => {
  const a = args.find((x) => x.startsWith(`--${nome}=`));
  return a ? a.slice(nome.length + 3) : null;
};
const login = args[2] && !args[2].startsWith('--') ? args[2]
  : (process.env.IZCLOUD_ADMIN_LOGIN || await perguntar('Login ADMIN do iZCloud: '));
const senha = args[3] && !args[3].startsWith('--') ? args[3]
  : (process.env.IZCLOUD_ADMIN_SENHA || await perguntar('Senha do admin: '));
if (!login || !senha) { console.error('Login/senha obrigatorios.'); process.exit(1); }

const slug = getArg('slug') || 'multicom_ponto';
const nome = getArg('nome') || 'Multicom Ponto';

async function api(path, { method = 'GET', body, token } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const texto = await res.text();
  let data = null;
  try { data = texto ? JSON.parse(texto) : null; } catch { /* texto */ }
  if (!res.ok) {
    const msg = data?.error || texto.slice(0, 500) || `HTTP ${res.status}`;
    const err = new Error(`${res.status} ${msg}`);
    err.status = res.status;
    throw err;
  }
  return data ?? texto;
}

try {
  console.log(`\nEntrando em ${BASE} como ${login}...`);
  const auth = await api('/api/auth/login', { method: 'POST', body: { login, senha } });
  if (!auth?.token) throw new Error('Login nao retornou token.');
  if (auth.perfil?.papel !== 'admin') {
    console.error('\nA conta informada nao e ADMIN da plataforma.');
    console.error('Entre com a conta de administrador (papel=admin), nao com a conta de cliente/empresa.');
    process.exit(1);
  }
  const token = auth.token;
  console.log(`Admin OK: ${auth.nome || login}`);

  const existentes = await api('/api/admin/integracoes', { token });
  const ja = (existentes || []).find((i) => i.slug === slug);

  if (ja) {
    console.log(`\nIntegracao "${slug}" ja existe (id ${ja.id}, tenants ${ja.tenants}).`);
    console.log('Como o secret nao e recuperavel, posso gerar uma NOVA credencial (o secret antigo para de funcionar).');
    const resp = await perguntar('Gerar nova credencial agora? (s/N): ', 'N');
    if (!/^s/i.test(resp)) {
      console.log('Nada alterado.');
      process.exit(0);
    }
    const cred = await api(`/api/admin/integracoes/${ja.id}/credencial`, { method: 'POST', token });
    console.log('\nNova credencial gerada:');
    console.log(`  client_id    : ${cred.client_id}`);
    console.log(`  client_secret: ${cred.client_secret}`);
    console.log('\nGuarde o client_secret agora: ele nao sera mostrado de novo.');
    process.exit(0);
  }

  const criada = await api('/api/admin/integracoes', {
    method: 'POST', token, body: { slug, nome, escopos: '*' },
  });
  console.log('\nIntegracao criada:');
  console.log(`  id           : ${criada.id}`);
  console.log(`  slug         : ${criada.slug}`);
  console.log(`  nome         : ${criada.nome}`);
  console.log(`  client_id    : ${criada.client_id}`);
  console.log(`  client_secret: ${criada.client_secret}`);
  console.log('\nGuarde o client_secret agora: ele nao sera mostrado de novo.');
  console.log('\nConfigure no backend do Multicom Ponto:');
  console.log(`  IZCLOUD_URL=${BASE}`);
  console.log(`  IZCLOUD_CLIENT_ID=${criada.client_id}`);
  console.log(`  IZCLOUD_CLIENT_SECRET=${criada.client_secret}`);
} catch (e) {
  console.error('\nERRO:', e.message);
  if (e.status === 404) {
    console.error('A rota nao existe no servidor. Faca o redeploy do commit que contem /api/admin/integracoes (22c9d88 ou posterior).');
  } else if (e.status === 401 || e.status === 403) {
    console.error('Confira login/senha e se a conta e ADMIN da plataforma (nao e conta de cliente nem operador de empresa).');
  }
  process.exitCode = 1;
} finally {
  rl.close();
}
