// test_integracao.mjs - valida a credencial da integracao no iZCloud.
//
// Uso:
//   IZCLOUD_URL=https://SEU_HOST IZCLOUD_CLIENT_ID=... IZCLOUD_CLIENT_SECRET=... node test_integracao.mjs
//   node test_integracao.mjs https://SEU_HOST CLIENT_ID CLIENT_SECRET
//
// Opcional:
//   --criar-tenant=EXT_ID   provisiona (idempotente) uma empresa/tenant de teste
//   --tenant=EXT_ID         consulta o resumo de um tenant existente
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

const rl = readline.createInterface({ input, output });
const perguntar = async (texto, padrao = '') => (await rl.question(texto)).trim() || padrao;

const args = process.argv.slice(2);
const getArg = (nome) => {
  const a = args.find((x) => x.startsWith(`--${nome}=`));
  return a ? a.slice(nome.length + 3) : null;
};

let BASE = (args.find((a) => /^https?:\/\//i.test(a)) || process.env.IZCLOUD_URL || '').replace(/\/+$/, '');
if (!BASE) BASE = (await perguntar('URL do iZCloud: ')).replace(/\/+$/, '');
const pos = args.filter((a) => !a.startsWith('--') && !/^https?:\/\//i.test(a));
const clientId = pos[0] || process.env.IZCLOUD_CLIENT_ID || await perguntar('client_id: ');
const clientSecret = pos[1] || process.env.IZCLOUD_CLIENT_SECRET || await perguntar('client_secret: ');
rl.close();

if (!BASE || !clientId || !clientSecret) {
  console.error('Informe URL, client_id e client_secret (argumentos ou env IZCLOUD_URL / IZCLOUD_CLIENT_ID / IZCLOUD_CLIENT_SECRET).');
  process.exit(1);
}

async function api(path, { method = 'GET', body, token, raw = false } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const texto = await res.text();
  if (raw) return { status: res.status, texto };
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
  console.log(`\niZCloud: ${BASE}`);
  const tok = await api('/api/integracoes/v1/token', {
    method: 'POST', body: { client_id: clientId, client_secret: clientSecret },
  });
  console.log('Token OK:', tok.token_type, '| integracao:', tok.integracao?.slug, '| expira em', tok.expires_in, 's');
  const token = tok.access_token;

  const empresas = await api('/api/integracoes/v1/empresas', { token });
  console.log(`\nTenants provisionados (${empresas.length}):`);
  for (const e of empresas) {
    console.log(`  - ${e.external_tenant_id} -> ${e.tenant} (${e.nome || '-'}) origem=${e.origem_sistema || '-'}`);
  }

  const criar = getArg('criar-tenant');
  if (criar) {
    const r = await api('/api/integracoes/v1/empresas', {
      method: 'POST', token,
      body: { external_tenant_id: criar, nome: `Teste Integracao ${criar}` },
    });
    console.log(`\nTenant ${r.novo ? 'criado' : 'ja existente'}: ${r.external_tenant_id} -> ${r.tenant}`);
  }

  const consultar = getArg('tenant');
  if (consultar) {
    const r = await api(`/api/integracoes/v1/empresas/${encodeURIComponent(consultar)}`, { token });
    console.log(`\nResumo do tenant ${consultar}:`);
    console.log(' ', JSON.stringify(r));
  }

  console.log('\nIntegracao validada com sucesso.');
} catch (e) {
  console.error('\nERRO:', e.message);
  if (e.status === 401) console.error('Confira client_id/client_secret e se a credencial ainda esta ativa.');
  if (e.status === 404) console.error('Confira a URL: /api/integracoes/v1 precisa estar deployado no iZCloud.');
  process.exitCode = 1;
}
