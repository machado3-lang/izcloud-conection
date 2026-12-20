# Multi-empregador, multi-REP e envio incremental

> Implementado em 23/11/2026. Substitui o modelo antigo em que “empresa”
> (tenant) e “empregador” eram tratados como a mesma coisa.

## 1. Modelo

```text
Conta/empresa iZCloud (tenant_0001)
  │
  ├── Empregador A (CNPJ/CPF, CEI, razão social)
  │     ├── REP 1 (equipamentos.id_Empregador = A)
  │     ├── REP 2
  │     └── Funcionários (pessoas.id_Empregador = A)
  │           ├── Funcionário 1 ── vinculado a REP 1 e REP 2 (equip_pessoa)
  │           └── Funcionário 2 ── vinculado a REP 2
  │
  └── Empregador B
        ├── REP 3
        └── Funcionários...
```

Regras:

- **1 tenant → N empregadores.**
- **1 empregador → N REPs** (`equipamentos.id_Empregador`).
- **1 empregador → N funcionários** (`pessoas.id_Empregador`).
- **1 funcionário → N REPs** (`equip_pessoa`, muitos-para-muitos).
- O funcionário só pode ser vinculado a REPs **do mesmo empregador** (validado
  no backend e filtrado na UI).
- O **empregador** é o CNPJ/CPF que aparece no AFD/cabeçalho; a **empresa**
  (tenant) é a conta do iZCloud.

## 2. Schema

| Tabela | Campo | Função |
|---|---|---|
| `empregadores` | `DataAtualizacao` | controle de alteração do cadastro |
| `equipamentos` | `id_Empregador` | empregador do REP (já existia) |
| `pessoas` | `id_Empregador` | empregador do funcionário (novo) |
| `equip_pessoa` | `UltimoEnvio` | cursor: quando o funcionário foi enviado àquele REP |

Migração automática em `core.js` (`aplicarMigracoesTenant`):

- adiciona `pessoas.id_Empregador`, `equip_pessoa.UltimoEnvio`,
  `empregadores.DataAtualizacao`;
- cria índice `pessoas.idx_empregador`;
- **backfill**: funcionário já vinculado a um REP herda o empregador do REP.

## 3. API

Empregadores (escopo do tenant):

```text
GET    /api/empregadores                  lista + contagem de REPs/funcionários
POST   /api/empregadores                  { RazaoSocial, CNPJ_CPF, CEI, Local }
PUT    /api/empregadores/:id
DELETE /api/empregadores/:id              só se não estiver em uso
GET    /api/empregadores/:id/pessoas
GET    /api/empregadores/:id/reps
```

Vínculo REP ↔ empregador:

```text
PUT /api/reps/:id/empregador   { id_Empregador }
```

Funcionários:

```text
GET  /api/pessoas?id_Empregador=...       filtra por empregador
POST /api/pessoas                          aceita pessoa.id_Empregador
PUT  /api/reps/:id/funcionarios            { ids: [...] } (valida empregador)
POST /api/pessoas/sincronizar              envia só o que mudou
```

## 4. Envio incremental (funcionários)

- `pessoas.DataAtualizacao` é atualizado em qualquer criação/alteração.
- `equip_pessoa.UltimoEnvio` guarda quando aquele funcionário foi enviado
  àquele REP.
- `POST /api/pessoas/sincronizar` seleciona apenas:

```sql
ep.UltimoEnvio IS NULL OR p.DataAtualizacao > ep.UltimoEnvio
```

- Depois de enviar com sucesso, grava `UltimoEnvio = NOW()`.
- Se não há nada pendente, responde `{ enviados: 0, motivo: 'sem alteracao' }`.
- Salvar a tela de vínculos **não** reenvia todo mundo: `definirVinculos`
  preserva `UltimoEnvio` dos vínculos que continuam e só marca NULL nos novos.

> O primeiro envio de um REP que já foi importado pode mandar todos uma vez
> (os vínculos antigos têm `UltimoEnvio` NULL). Depois disso, só alterações.

## 5. UI

- Nova aba **Empregadores**: CRUD (inclui **CPF do responsável**), contagem de
  REPs/funcionários, editar/excluir.
- Aba **REPs**:
  - a lista de **REPs cadastrados** fica no topo;
  - cada REP tem um **select de empregador** (salva na hora), o botão
    **Funcionários** e o botão **Enviar empresa**;
  - o botão **Enviar empresa** grava o empregador na memória do REP via
    `edit_company`:
    - no `nuvem_puxa`/LAN envia na hora por IP/porta;
    - no `rep_empurra` marca pendente e o canal envia na próxima conexão do REP;
  - o canal também envia automaticamente quando o cadastro do empregador muda
    (`empregadores.DataAtualizacao > equipamentos.EmpresaEnviadaEm`);
  - o botão **Funcionários** abre um modal com os funcionários daquele
    empregador, todos marcados por padrão, com **Marcar todos** e a opção de
    desmarcar quem quiser deixar de fora;
  - a caixa **“Já estão no REP (não reenviar)”** marca `UltimoEnvio = NOW()`
    nos vínculos novos (padrão ligado no `rep_empurra`), evitando reenviar quem
    já está no equipamento;
  - **Sondar** e **Cadastrar manualmente** ficam abaixo, como opções
    secundárias (o Sondar roda no servidor; não alcança REP na LAN quando o
    iZCloud está na nuvem).
- Aba **Funcionários**:
  - filtro por **empregador**;
  - coluna “Empregador”;
  - o cadastro de funcionário aceita o empregador;
  - ao selecionar um REP, a lista já filtra pelo empregador do REP.
- O cartão do topo é a **conta/empresa do iZCloud**; os empregadores ficam na
  aba **Empregadores**. O antigo botão “Vincular empresa” foi substituído pelo
  select de empregador no REP.

## 6. Fluxos de uso

### 6.1 REP já existente (tem empresa/funcionários/marcações)

1. O REP conecta no canal iDCloud (`rep_empurra`) ou é sondado por IP
   (`nuvem_puxa`).
2. `load_company` + `load_users` importam empregador, funcionários e templates.
3. `pessoas.id_Empregador` é preenchido com o empregador do REP.
4. O AFD é coletado e armazenado.
5. Na UI, o empregador aparece na aba **Empregadores** e no select do REP.

### 6.2 REP novo (cadastrar no iZCloud e enviar)

1. Cadastre o **empregador** na aba Empregadores.
2. Cadastre os **funcionários** com o empregador.
3. Cadastre o REP e selecione o empregador.
4. Vincule os funcionários ao REP (aba Funcionários → selecione o REP →
   marque os funcionários → Salvar).
5. Envie com **“Enviar vinculados”**:
   - envia só quem nunca foi enviado ou mudou;
   - depois marca `UltimoEnvio`.
6. O cadastro do **empregador** no REP é feito pelo comando `edit_company`
   (confirmado no firmware: `tipo_doc` 1=CNPJ/2=CPF, `cpf_cnpj`, `cei`, `cpf`
   do responsável, `name`, `address`):
   - no `nuvem_puxa`/LAN, use **Enviar empresa** (envia por IP/porta);
   - no `rep_empurra`, **Enviar empresa** marca pendente; o canal envia na
     próxima conexão do REP (antes do `get_afd`);
   - o canal também reenvia automaticamente quando o empregador é editado no
     iZCloud (`DataAtualizacao` maior que `EmpresaEnviadaEm`).

## 7. Sincronização automática pelo canal iDCloud

O `get_idcloud` do REP informa `interval: 2078000` ms (~34,6 minutos). Esse é o
**período entre ciclos de sincronização** do iDCloud, não o tempo de conexão. O
REP conecta no canal de tempos em tempos (ou ao ligar/desligar o iDCloud) e,
em cada conexão, o `idcloudServer` agora faz a sincronização **bidirecional**
antes do `get_afd` (que fecha a conexão):

1. lê `load_users` do REP (paginado, com templates);
2. **nuvem → REP:** envia os vínculos pendentes
   (`equip_pessoa.UltimoEnvio IS NULL OR p.DataAtualizacao > ep.UltimoEnvio`)
   com `add_users` (novos) ou `update_users` (já existentes), e marca
   `UltimoEnvio = NOW()`;
3. **REP → nuvem:** importa/atualiza `pessoas`, templates e vínculos dos
   funcionários que estão no aparelho (o aparelho vira a fonte para quem não
   estava pendente na nuvem);
4. só então baixa o AFD (cursor `ultimo_nsr` tipo 3).

Com isso o comportamento fica igual ao iDCloud oficial para funcionários:

- cadastrar/alterar um funcionário na nuvem e vinculá-lo ao REP → ele é enviado
  automaticamente na próxima conexão do REP (até ~34 min, ou imediato ao
  religar/forçar o iDCloud);
- cadastrar/alterar um funcionário no equipamento → ele aparece/atualiza na
  nuvem na próxima conexão, já vinculado ao REP;
- `POST /api/pessoas/sincronizar` (“Enviar vinculados”) continua para o modo
  `nuvem_puxa`/LAN e para envio imediato.

> `add_users`/`update_users` usam `?mode=671` quando o REP é 671 (CPF); o
> parser do canal aceita query string no comando.

## 7.1 Limitações / próxima fase

1. **Empregador no REP (implementado).**
   O firmware tem `load_company` (leitura) e **`edit_company`** (gravação). O
   iZCloud envia pelo botão **Enviar empresa** e automaticamente quando o
   cadastro muda. Campos enviados: `tipo_doc` (1=CNPJ/2=CPF), `cpf_cnpj`,
   `cei`, `cpf` (CPF do responsável), `name`, `address`.
   Se o cloud não tiver o CPF do responsável (cadastro importado antigo), o
   canal lê o `load_company` do REP para não apagar o valor que já está lá.
2. **Exclusão de funcionário no REP.** `remove_users` existe, mas ainda não há
   fila de exclusão; remover o vínculo no iZCloud não remove o usuário do
   equipamento.
3. **Conflito de edição simultânea.** Se o mesmo funcionário for alterado na
   nuvem e no REP entre duas conexões, o canal envia primeiro a versão da nuvem
   (pendente) e não sobrescreve de volta com a leitura antiga do REP; a versão
   do aparelho é descartada nesse ciclo.
4. **Troca de empregador de um REP já vinculado.** A validação impede novos
   vínculos cruzados, mas vínculos antigos devem ser revisados ao trocar o
   empregador.
5. **Templates no sync periódico.** O `load_users` do canal lê com templates;
   é mais pesado, mas mantém digitais/facial atualizados.

## 8. Migração de dados existentes

No boot, `migrarTenantsExistentes()` roda `aplicarMigracoesTenant()` em todos os
tenants ativos. Para o tenant atual:

- adiciona as colunas/índice;
- preenche `pessoas.id_Empregador` a partir do REP vinculado;
- **tenant com um único empregador:** funcionários e REPs sem empregador herdam
  esse empregador (recupera o caso em que os vínculos `equip_pessoa` foram
  perdidos antes da migração);
- não altera `UltimoEnvio` (o primeiro envio pode mandar todos uma vez).

## 9. Recuperar vínculos perdidos

Se os funcionários aparecerem com “Empregador (sem)” e “REPs: nenhum”:

1. Confirme que o empregador existe na aba **Empregadores** (para tenant com um
   único empregador, o boot preenche `pessoas.id_Empregador` e
   `equipamentos.id_Empregador`).
2. Na aba **REPs**, clique em **Vincular todos** na linha do REP. Isso cria os
   vínculos `equip_pessoa` de todos os funcionários do empregador e marca
   `UltimoEnvio = NOW()` (eles já estavam no REP; não reenvia).
3. Para funcionários novos, use o vínculo individual na aba **Funcionários** +
   **Enviar vinculados** (no `nuvem_puxa`), que deixa `UltimoEnvio = NULL` para
   enviar.

> `POST /api/reps/:id/vincular-todos` faz o mesmo pela API.

## 11. Usuários do REP × funcionários do iZCloud

O REP pode ter usuários que **não são funcionários** (PIS/CPF curto, ex.:
`ADMIN` PIS `123`, `TESTE IDCLOUD ZC` PIS `54321`, `TESTE` PIS `1`). Eles são
códigos internos/admin/teste do equipamento; o iZCloud só importa como
funcionário quem tem PIS/CPF com mais de 6 dígitos (`documentoValido`).

Para deixar isso transparente:

- o snapshot completo do `load_users` fica em `rep_usuarios` (substituído a
  cada importação/sync), com `valido` 1/0 e `id_pessoa` quando importado;
- `equipamentos.qtdePessoas`/`qtdeDigitais` são atualizados com o
  `get_system_information` (`user_count`/`template_count` = 21/34);
- a aba **REPs** mostra **Usuários no REP** (21, com “18 válidos · 3 ignorados”)
  e **Funcionários** (18 no iZCloud);
- o botão **Usuários do REP** abre a lista completa (documento, nome, código,
  matrícula, situação: Funcionário × Ignorado por PIS/CPF curto);
- a aba **Funcionários** mostra o resumo quando um REP está selecionado;
- o toast da importação informa “18 funcionário(s) de 21 usuário(s) (3
  ignorado(s) por PIS/CPF curto)”;
- API: `GET /api/reps/:id/usuarios` → `{ total, validos, ignorados, usuarios }`.

Os ignorados **não** entram em `pessoas`, AFD/AEJ nem envio de funcionários;
ficam apenas no snapshot/visualização.

## 12. Nota sobre a contagem de NSR do REP

O `get_system_information` do REP devolve `last_nsr` (todos os registros, ex.:
38549) e `cuts` (contador de cortes). O AFD tipo 3 só contém as marcações: no
caso real de 19/12/2026, o AFD tinha 37.925 batidas e a última tipo 3 era
38537, enquanto `last_nsr` era 38549 — os NSRs restantes são registros que não
são batida. Use o AFD/`rep_coletas.ultimo_nsr` (tipo 3) como cursor, não o
`last_nsr` bruto do equipamento.
