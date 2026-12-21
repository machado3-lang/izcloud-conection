# API de integracao iZCloud -> sistemas de pontos (Multicom Ponto)

> Primeira versao (21/12/2026). O sistema de pontos e' o cliente server-to-server;
> o usuario final nao acessa o iZCloud.

## 1. Como funciona

```text
Multicom Ponto (backend)
   │  1) POST /api/integracoes/v1/token  (client_id + client_secret)
   │  2) Bearer token curto (JWT)
   │  3) /api/integracoes/v1/... (empresas, empregadores, funcionarios, reps, idfaces, marcacoes)
   ▼
iZCloud (Railway)
   ├─ integracoes / integracao_credenciais / integracao_tenants
   ├─ 1 cliente do Multicom Ponto = 1 tenant (schema tenant_XXXX)
   ├─ empregadores / pessoas / equipamentos / idface_dispositivos
   └─ origem_sistema + id_integracao + external_id em cada cadastro
```

- O `client_secret` so' aparece uma vez (na criacao/rotacao).
- O token JWT e' de curta duracao (`INTEGRACAO_JWT_TTL`, padrao `2h`).
- Toda escrita fica em `integracao_auditoria` e marca `origem_sistema` (`multicom_ponto`)
  nos registros do tenant.
- O `external_id` e' o ID do registro no Multicom Ponto (idempotencia/upsert).

## 2. Criar a integracao (admin iZCloud)

Jeito mais facil (script interativo, usa login ADMIN da plataforma):

```bash
node criar_integracao.mjs https://SEU_HOST login_admin senha_admin
```

O script faz login, cria a integracao `multicom_ponto` (se ainda nao existir) e
mostra `client_id`/`client_secret`. Se ja existir, pergunta se deseja gerar uma
nova credencial (rotacionar).

Ou via `POST /api/admin/integracoes` com o JWT de uma conta `papel = admin`:

```bash
curl -X POST https://SEU_HOST/api/admin/integracoes \
  -H "Authorization: Bearer $TOKEN_ADMIN" \
  -H "Content-Type: application/json" \
  -d '{"slug":"multicom_ponto","nome":"Multicom Ponto","escopos":"*"}'
```

Resposta:

```json
{
  "id": 1,
  "slug": "multicom_ponto",
  "nome": "Multicom Ponto",
  "client_id": "int_multicom_ponto_xxxxxxxx",
  "client_secret": "...."
}
```

Outros endpoints admin:

```text
GET  /api/admin/integracoes
GET  /api/admin/integracoes/:id/tenants
POST /api/admin/integracoes/:id/credencial   (rotaciona; o secret antigo para de funcionar)
```

> Guarde `client_secret` no cofre/env do Multicom Ponto (`IZCLOUD_CLIENT_ID`,
> `IZCLOUD_CLIENT_SECRET`). Ele nao e' recuperavel depois.

### Validar a credencial

```bash
IZCLOUD_URL=https://SEU_HOST IZCLOUD_CLIENT_ID=... IZCLOUD_CLIENT_SECRET=... node test_integracao.mjs
# opcional: --criar-tenant=teste-multicom   ou   --tenant=teste-multicom
```

O script troca credencial por token, lista os tenants da integracao e
opcionalmente cria/consulta um tenant de teste.

## 3. Token

```http
POST /api/integracoes/v1/token
Content-Type: application/json

{ "client_id": "...", "client_secret": "..." }
```

Resposta:

```json
{
  "access_token": "<jwt>",
  "token_type": "Bearer",
  "expires_in": 7200,
  "integracao": { "slug": "multicom_ponto", "nome": "Multicom Ponto" }
}
```

As chamadas seguintes usam `Authorization: Bearer <access_token>`.

## 4. Empresas (tenants)

O Multicom Ponto cria uma empresa e o iZCloud provisiona o tenant isolado:

```http
POST /api/integracoes/v1/empresas
Authorization: Bearer <token>
Content-Type: application/json

{
  "external_tenant_id": "cliente-123-no-multicom",
  "nome": "Cliente XYZ",
  "razao_social": "Cliente XYZ LTDA",
  "cnpj": "12345678000199",
  "tipo_documento": "CNPJ",
  "cei": "123",
  "responsavel_nome": "Fulano",
  "responsavel_cpf": "12345678901"
}
```

- E' **idempotente** por `external_tenant_id`: repetir devolve o mesmo tenant.
- Resposta: `{ external_tenant_id, id_cliente, tenant: "tenant_0007", nome, novo: true }`.
- Guarde o `external_tenant_id`; todas as rotas seguintes usam esse segmento.
- `GET /api/integracoes/v1/empresas` lista os tenants da integracao.
- `GET /api/integracoes/v1/empresas/:externalTenantId` devolve resumo/contagens.

## 5. Cadastros (upsert por external_id)

Todas as rotas abaixo ficam sob:

```text
/api/integracoes/v1/empresas/:externalTenantId
```

### 5.1 Empregadores

```text
GET  .../empregadores
POST .../empregadores          { external_id, nome, cnpj, cei, local, responsavel_cpf }
PUT  .../empregadores/:externalId
```

```json
{
  "external_id": "emp-1",
  "nome": "Fazenda Exemplo",
  "cnpj": "12345678000199",
  "cei": "1234",
  "local": "Sede",
  "responsavel_cpf": "12345678901"
}
```

### 5.2 Funcionarios

```text
GET  .../funcionarios
POST .../funcionarios          { external_id, nome, cpf, pis, matricula, codigo, id_empregador | external_empregador_id }
PUT  .../funcionarios/:externalId
```

```json
{
  "external_id": "func-1",
  "nome": "Joao Silva",
  "cpf": "12345678901",
  "pis": "12345678901",
  "matricula": 5,
  "external_empregador_id": "emp-1"
}
```

- Pode enviar `external_empregador_id` (resolve pelo mapa do tenant) ou o
  `id_empregador` devolvido pelo iZCloud.

### 5.3 REPs iDClass

```text
GET  .../reps
POST .../reps                  { external_id, serial, nome, ip, porta, passcode, rep_type, modo, tipo_equipamento, external_empregador_id }
PUT  .../reps/:externalId
```

```json
{
  "external_id": "rep-1",
  "serial": "00014003750029470",
  "nome": "REP Portaria",
  "ip": "192.168.100.132",
  "porta": 5432,
  "passcode": "admin",
  "rep_type": "1510",
  "modo": "rep_empurra",
  "tipo_equipamento": "idclass",
  "external_empregador_id": "emp-1"
}
```

- O serial numerico vira `id_Equipamento` no contrato iDCloud.
- `GET .../reps` devolve status, empregador, contagens e `external_id`.
- Vinculo de funcionarios ao REP:

```text
GET .../reps/:externalId/funcionarios
PUT .../reps/:externalId/funcionarios
    { "funcionarios_external_ids": ["func-1", "func-2"] }
```

O `PUT` substitui o conjunto de funcionarios vinculados ao REP (`equip_pessoa`);
os novos ficam pendentes para enviar ao REP na proxima conexao/sync.

### 5.4 iDFace (coletor REP-P)

```text
GET  .../idfaces
POST .../idfaces               { external_id, serial, device_id, nome, portaria, idcloud_code, external_empregador_id }
PUT  .../idfaces/:externalId
GET  .../idfaces/:externalId/usuarios?comFoto=1
POST .../idfaces/:externalId/sincronizar
```

```json
{
  "external_id": "idface-1",
  "serial": "0M0610/004FC8",
  "device_id": "4409423879491528",
  "nome": "iDFace Recepcao",
  "portaria": "671",
  "idcloud_code": "73075630",
  "external_empregador_id": "emp-1"
}
```

- A resposta traz `push_base` e `push_url`; o servico que exibe/configura o
  aparelho usa o `push_base` (ou um dominio white-label apontando para ele).
- `GET .../idfaces` devolve o status de contato, usuarios, faces, fila etc.

## 6. Marcacoes

```text
GET /api/integracoes/v1/empresas/:externalTenantId/marcacoes
    ?desde=2026-12-01&ate=2026-12-31&limite=1000
```

Devolve uma lista unificada de iDClass (`afd` tipo 3) e iDFace
(`idface_marcacoes`), com:

```json
{
  "origem": "idclass",
  "tipo_equipamento": "idclass",
  "equipamento_external_id": "rep-1",
  "equipamento_id": 14003750029470,
  "equipamento_nome": "REP Portaria",
  "device_user_id": null,
  "documento": "12345678901",
  "nsr": 38558,
  "data_hora": "2026-12-20T08:40:00.000Z",
  "data_hora_utc": "2026-12-20T08:40:00.000Z",
  "fuso": null,
  "tipo_registro": "3",
  "linha": "0000385583..."
}
```

- Para iDFace, `origem` e' `export_afd` ou `access_logs` e `tipo_registro` e' `3`.
- Use `desde`/`ate` (ISO ou `YYYY-MM-DD`) como cursor incremental.
- AFD bruto/fotos: `GET /api/idface/arquivos` / `.../download` autenticando como
  integracao? (proxima fase: expor download direto na API v1 com checagem do tenant).

## 7. Proximos passos da integracao

1. Criar a integracao `multicom_ponto` no admin e configurar
   `IZCLOUD_URL`, `IZCLOUD_CLIENT_ID`, `IZCLOUD_CLIENT_SECRET` no backend do
   Multicom Ponto.
2. No Multicom Ponto, no cadastro de empresa/empregador/funcionario/equipamento,
   chamar os endpoints desta API (guardando `external_tenant_id` da empresa).
3. Para iDFace, mostrar o `push_base` (idealmente em dominio white-label) e
   configurar no browser do aparelho; o iZCloud cuida da fila/sync.
4. Consumir `/marcacoes` de forma incremental para a apuracao do Multicom Ponto.
5. Proximas evolucoes: download de AFD bruto pela API v1, webhooks de
   sincronizacao/novas marcacoes e escopos por credencial.
