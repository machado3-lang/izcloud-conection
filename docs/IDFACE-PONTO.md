# iDFace no modo ponto (push) — sincronização e ponte para o sistema de pontos

> Atualizado em 20/12/2026.

## 1. Papel do iZCloud

O iZCloud é **coletor + repositório + ponte**:

```text
iDFace (modo ponto)
   │  push HTTPS de saída (o aparelho busca comandos)
   ▼
iZCloud (Railway)
   ├─ fila de comandos e resultados (auditoria)
   ├─ usuários + CPF/PIS + foto/face (timestamp, hash, base64)
   ├─ marcações (AFD 595/671 e access_logs)
   ├─ AFD bruto salvo em data/afd/<schema>/
   └─ API para o sistema de pontos (Multicom Ponto / sistema próprio)
```

O iZCloud **não cadastra faces** nem envia usuários/biometria para o iDFace.
Ele apenas guarda e disponibiliza o que o equipamento entrega (incluindo a foto
usada no reconhecimento facial), para o sistema de pontos consumir.

## 2. Configuração do push no iDFace

1. Criar o dispositivo no iZCloud pela tela **REPs → Cadastrar REP / equipamento
   manualmente → Tipo: iDFace (modo ponto / push)**: informe o número de série e
   o Device ID. O iZCloud gera o token e mostra o **Endereço do Servidor**
   (`push_base`), com botão **Copiar endereço**. Também é possível criar pela
   API `POST /api/idface/dispositivos`:

   ```text
   https://SEU_HOST/api/idface/<schema>/<token>
   ```

   No browser do iDFace: **iDCloud → Modo iDCloud Personalizado** → cole o
   Endereço do Servidor; ajuste **Período (s)** (10 no teste; 60/300 em
   produção) e salve. O Código iDCloud e o número de série já aparecem no
   próprio equipamento.

2. Alternativamente, pelo script `config_idface_push.mjs`, gravar
   `push_server.push_remote_address` com esse **base** (sem `/push`):

   ```bash
   node config_idface_push.mjs 192.168.100.138 https://SEU_HOST/api/idface/tenant_0001/TOKEN --period=10
   ```

   - O firmware acrescenta `/push` e `/result` sozinho.
   - **Não** enviar `push_attributes` no firmware 6.26.4 (campo não existe).
   - Para produção, `--period=60` ou `--period=300`; para teste, `--period=10`.
   - O `push_remote_address` é uma URL/domínio; não precisa de IP fixo nem VPS.

3. No próximo poll o equipamento já aparece com `ultimo_contato`, `device_id`,
   `usuarios`, `faces` e `marcacoes` na listagem
   (`GET /api/idface/dispositivos`).

### 2.1 Empregador do iDFace (REP-P/coletor)

Um empregador pode ter **vários equipamentos**: um REP-C iDClass (ou iDClass
Facial) e um ou mais iDFace (coletor REP-P). O vínculo é pelo `id_Empregador`:

- no cadastro manual do iDFace, escolha o empregador existente **ou**
  `＋ Cadastrar novo empregador…` (abre o cadastro e já vincula);
- na lista **iDFace cadastrados (push)**, cada linha tem o seletor **Empregador**
  (troca a qualquer momento ou cria um novo e vincula na hora);
- na lista de REPs iDClass, o seletor de empregador também ganhou
  `＋ Cadastrar novo empregador…`;
- na aba **Empregadores**, a contagem de REPs soma iDClass + iDFace ativos;
  não é possível excluir um empregador que ainda está vinculado a REP/iDFace/
  funcionário (reatribua antes).

API: `PUT /api/idface/dispositivos/:id` aceita `{ "id_Empregador": 3 }` (ou
`null` para desvincular). `GET /api/idface/dispositivos` devolve `Empregador`,
`EmpregadorDoc`, `id_Empregador` e o `push_base`.
`GET /api/idface/usuarios` também traz `id_Empregador`, `empregador` e
`empregador_doc` do dispositivo de cada usuário.

### 2.2 Inativar x excluir iDFace

- **Inativar** (`POST /api/idface/dispositivos/:id/inativar`): para o push
  (o token deixa de ser aceito), mas preserva marcações, usuários, faces,
  vínculos, comandos e arquivos. O aparelho aparece como **inativo** na lista e
  pode ser **reativado** (`POST /api/idface/dispositivos/:id/reativar`).
- **Excluir definitivamente** (`POST /api/idface/dispositivos/:id/excluir`,
  corpo `{ "senha": "...", "confirmar": true }`): exige ser admin da empresa,
  a senha do usuário logado e a confirmação do aviso de perda. Apaga o
  dispositivo e **todas** as marcações, usuários/faces, vínculos, comandos,
  resultados e arquivos AFD vinculados a ele. Ação irreversível.

Na tela, a lista **iDFace cadastrados (push)** tem os botões **Editar**,
**Inativar** / **Reativar** e **Excluir…** (abre o modal com aviso, checkbox de
confirmação e senha). Quando o iDFace está inativo, o cartão fica recolhido
mostrando apenas nome, serial, device ID, status e os botões **Reativar** /
**Excluir…**.

### 2.3 REPs iDClass: inativar, reativar, editar e excluir

O mesmo fluxo existe para os REPs iDClass (`equipamentos.Ativo`):

- **Editar** (`PUT /api/reps/:id`): altera nome, número de série/id
  (`id_Equipamento`), IP, porta, passcode, portaria, modo, tipo e empregador.
  Trocar o número de série propaga o novo id para `afd`, `marcacoes`,
  `equip_pessoa`, `sync_status`, `rep_coletas`, `rep_usuarios` e
  `afd_arquivos` dentro de uma transação;
- **Inativar** (`POST /api/reps/:id/inativar`): para o poller/coleta e mantém o
  histórico; na lista o REP inativo fica recolhido (nome, serial, status,
  Reativar/Excluir);
- **Reativar** (`POST /api/reps/:id/reativar`);
- **Excluir…** (`POST /api/reps/:id/excluir`, `{ senha, confirmar: true }`):
  exige admin + senha do usuário e apaga marcações (`afd`, `marcacoes`),
  vínculos (`equip_pessoa`), `sync_status`, `rep_coletas`, `rep_usuarios`,
  `afd_arquivos` e o equipamento.

### 2.4 Exportação de AFD por empregador

Na aba **AFD → Exportar AFD por período**, ao escolher o empregador a lista
mostra **todos os equipamentos ativos vinculados a ele**: REPs iDClass e
iDFaces. Para iDClass o AFD é gerado pelo período/filtro; para iDFace é usado
o **AFD bruto** salvo pelo push (`afd_arquivos`, origem `idface`), mantendo
header/trailer/CRC originais.

## 3. Sincronização automática (push)

Em cada `GET /api/idface/<schema>/<token>/push`, o iZCloud:

1. valida o token e o `deviceId` (BIGINT comparado como texto);
2. registra `ultimo_contato`/`uuid`;
3. se **não há comando pendente/entregue** e o intervalo `sync_intervalo`
   venceu, enfileira um ciclo automático (`sync_auto = 1` por padrão);
4. entrega **um comando por poll** (formato single validado no iDFace real).

Ordem do ciclo automático:

1. `system_information` — apenas se faltar `serial`, `device_id`,
   `iDCloud_code` ou `firmware`;
2. `load_objects users` — snapshot de usuários (sem senhas/hashes);
3. `load_objects c_users` — CPF (tabela customizada do iDFace);
4. `user_list_images` (`GET`, `queryString: get_timestamp=1`) — lista de fotos;
5. `export_afd` — AFD incremental (`initial_nsr = maior NSR tipo 3 + 1`; se não
   houver, completo). Formato `671` usa `queryString: mode=671`; `595` não usa
   `queryString`;
6. ao receber o resultado de `user_list_images`, o iZCloud compara os
   timestamps com os já gravados e enfileira `user_get_image_list` **somente
   para fotos novas/alteradas**, em lotes (`IDFACE_FOTO_LOTE`, padrão 10).

O ciclo pode ser disparado manualmente:

```text
POST /api/idface/dispositivos/:id/sincronizar
GET  /api/idface/dispositivos/:id/comandos?limite=50
```

Controle por dispositivo (`PUT /api/idface/dispositivos/:id`):

```json
{ "sync_auto": 1, "sync_intervalo": 300 }
```

`coletar` continua disponível para comandos avulsos:

```text
POST /api/idface/dispositivos/:id/coletar
  { "tipo": "afd" | "logs" | "usuarios", "modo": "completo" | "nsr" | "data" }
```

## 4. Informações da face (sem cadastro de faces no iZCloud)

O iDFace usa a **foto do usuário** no reconhecimento facial. O iZCloud guarda
essa foto em `idface_usuarios`:

| Coluna | Conteúdo |
|---|---|
| `image_timestamp` | `users.image_timestamp` (0 = sem imagem) |
| `foto` | imagem em base64 (sem prefixo `data:`) |
| `foto_mime` | `image/jpeg` ou `image/png` |
| `foto_timestamp` | timestamp da foto no equipamento |
| `foto_sha256` | SHA-256 dos bytes da imagem (deduplicação/verificação) |
| `foto_tamanho` | tamanho em bytes |
| `foto_atualizada_em` | quando o iZCloud recebeu/atualizou |

Também ficam `registration` (PIS/matrícula), `cpf` (de `c_users`), `nome`,
`last_access`, `user_type_id`, `begin_time`, `end_time`.

A auditoria (`idface_resultados`) grava a resposta de `user_get_image_list`
**sem repetir o base64 da imagem** (só metadados), evitando duplicar o volume.

> **Limite do firmware:** a API oficial não expõe download do *template*
> facial cadastrado (`face_template_enroll/extract/match` trabalham com
> imagem/template extraído, não com o template já salvo no aparelho). O que o
> iDFace entrega para leitura é a **foto** do usuário e o `image_timestamp`.
> Se o equipamento estiver com `keep_user_image=0`, a foto é removida após o
> cadastro facial e só resta o timestamp/indicação de imagem.

### 4.0 Visualização na aba Funcionários

Na aba **Funcionários**, o seletor de equipamento agora agrupa **iDClass
(REP-C)** e **iDFace (coletor REP-P)** e é filtrado pelo empregador escolhido.
Ao selecionar um iDFace, a tela mostra os usuários sincronizados do aparelho
(`device_user_id`, nome, PIS/matrícula, CPF), indica quem tem **foto/face**,
permite **Ver foto** (busca a imagem no iZCloud) e mostra o funcionário do
iZCloud vinculado (por `idface_vinculos` ou match automático de CPF/PIS).
O iDFace não recebe funcionários do iZCloud; ele é coletor/ponte.

### 4.1 API de leitura para o sistema de pontos

Autenticação igual ao resto do iZCloud: JWT `Bearer` ou Basic da empresa +
`X-Client-DB: tenant_0001`.

```text
GET /api/idface/usuarios?idDispositivo=&documento=&limite=&comFoto=0|1
GET /api/idface/usuarios/:idDispositivo/:deviceUserId/foto
GET /api/idface/usuarios/:idDispositivo/:deviceUserId/foto?formato=json
GET /api/idface/dispositivos/:id/usuarios?comFoto=0|1
GET /api/idface/dispositivos/:id/usuarios/:deviceUserId/foto
```

- `comFoto=1` inclui `foto` (base64) na listagem; por padrão só metadados
  (`tem_foto`, `foto_timestamp`, `foto_sha256`, `foto_tamanho`, `foto_mime`).
- O endpoint `/foto` devolve `image/jpeg` ou `image/png` direto; com
  `?formato=json` devolve `{ image, foto_timestamp, foto_sha256, ... }`.
- `GET /api/idface/marcacoes` e `GET /api/idface/arquivos` continuam sendo a
  leitura das marcações e do AFD bruto.

Exemplo:

```bash
curl "https://SEU_HOST/api/idface/usuarios?idDispositivo=1" \
  -u "empresa:senha" -H "X-Client-DB: tenant_0001"

curl -o face.jpg "https://SEU_HOST/api/idface/usuarios/1/70175681172/foto" \
  -u "empresa:senha" -H "X-Client-DB: tenant_0001"
```

## 5. Roteiro de teste com o equipamento real

Equipamento de homologação: `192.168.100.138:80` (`admin/admin`), firmware
6.26.4, `device_id=4408801109364847`, serial `0M0200/02506F`.

1. Ligar o iDFace na mesma rede e confirmar:
   ```bash
   node test_idface.mjs 192.168.100.138
   ```
   O diagnóstico mostra usuários, `image_timestamp`, `user_list_images` e
   tamanho das fotos (somente leitura).
2. Criar o dispositivo no iZCloud (guia `test_izcloud.mjs`, opção 3).
3. Apontar o push do iDFace para o `push_base` (script `config_idface_push.mjs`).
   Para teste use `--period=10`.
4. No guia `test_izcloud.mjs`:
   - opção 2 lista dispositivos (`Usuarios`, `Faces`, `Ultima sync`, contato);
   - opção 4 → **4) sincronizar tudo** enfileira o ciclo completo (ou aguarde o
     ciclo automático);
   - opção 13 mostra usuários/CPF/faces e permite baixar uma foto;
   - opção 5 mostra as marcações; opção 6 baixa o AFD bruto.
5. No Railway, conferir os logs:
   ```text
   [idface] sync automatico do dispositivo 1: 4 comando(s)
   [idface] resultado disp=1 endpoint=load_objects marcacoes=0 usuarios=65 fotos=0 ...
   [idface] resultado disp=1 endpoint=user_get_image_list ... fotos=10
   [idface] resultado disp=1 endpoint=export_afd ... marcacoes=... arquivo=...
   ```
6. Opcionalmente, registrar uma marcação no iDFace e repetir a coleta para ver
   o NSR subir e o AFD incremental trazer só o que mudou.

## 6. Pontos de atenção

- O iDFace precisa alcançar o iZCloud por HTTPS válido; `izcloud.com.br` /
  Railway servem. O caminho precisa ser a base com schema e token.
- `push_request_timeout` recomendado: `60000` (AFD completo pode demorar).
- Cada poll executa no máximo um comando; o ciclo leva vários polls. Com
  `push_request_period=10` o ciclo completo roda em ~1 minuto; com `300`, pode
  levar dezenas de minutos (normal para produção).
- Fotos ficam no MySQL do tenant (não dependem do volume do AFD). O AFD bruto
  ainda depende de volume em `/app/data/afd` na Railway.
- O `users.id` do iDFace é o documento que sai no AFD (`registration` e
  `c_users.cpf` são separados); o vínculo versionado `idface_vinculos` existe
  para não perder marcações se o usuário for recriado.
