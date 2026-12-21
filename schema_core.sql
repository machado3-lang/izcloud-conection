-- schema_core.sql - Banco "core" do iZCloud
-- Dois niveis:
--   contas  = login do CLIENTE do iZCloud (quem compra o sistema). Uma conta
--             pode ter VARIAS empresas (filiais). Cada conta so enxerga as suas.
--   clientes = EMPRESA (tenant). Pertence a uma conta (id_conta) e tem o perfil
--             completo (razao social, CNPJ, endereco, responsavel). Continua sendo
--             o "numero do banco" (schema_name) e a credencial de API externa.

CREATE DATABASE IF NOT EXISTS izcloud_core;
USE izcloud_core;

-- Conta do cliente do iZCloud (login web). Isolada: so enxerga suas empresas.
-- papel = 'admin'  -> administrador da PLATAFORMA (cria contas, ve todas as
--                     empresas). Entra em /admin.html.
-- papel = 'cliente' -> cliente normal: so as suas empresas.
CREATE TABLE IF NOT EXISTS contas (
  id_conta   INT AUTO_INCREMENT PRIMARY KEY,
  login      VARCHAR(64) NOT NULL UNIQUE,
  senha_hash VARCHAR(255) NOT NULL,          -- "salt:hash" (scrypt)
  nome       VARCHAR(120),
  papel      ENUM('admin','cliente') NOT NULL DEFAULT 'cliente',
  ultimo_login DATETIME,
  criado_por INT,                            -- id_conta do admin que criou
  ativo      BIT DEFAULT 1,
  criado_em  DATETIME
);

-- Empresas (tenants). schema_name == "numero do banco" do iDCloud.
CREATE TABLE IF NOT EXISTS clientes (
  id_cliente        INT AUTO_INCREMENT PRIMARY KEY,
  id_conta          INT,                       -- dono (contas.id_conta)
  login             VARCHAR(64) UNIQUE,        -- credencial de API externa (Secullum)
  senha_hash        VARCHAR(255),              -- "salt:hash" (scrypt) - API externa
  schema_name       VARCHAR(64) NOT NULL,      -- ex.: tenant_0007
  razao_social      VARCHAR(160),
  nome_empresa      VARCHAR(120),
  tipo_documento    ENUM('CNPJ','CPF') DEFAULT 'CNPJ',
  cnpj              VARCHAR(20),                 -- CNPJ ou CPF, conforme tipo_documento
  cei               VARCHAR(20),                 -- CEI (INSS), opcional
  endereco          VARCHAR(200),
  responsavel_nome  VARCHAR(120),
  responsavel_cpf   VARCHAR(20),
  origem_sistema    VARCHAR(40) DEFAULT 'izcloud_web',
  ativo             BIT DEFAULT 1,
  criado_em         DATETIME
);

-- Usuarios/operadores de UMA empresa (multi-usuario por empresa).
-- A conta da empresa (contas) e o admin; aqui ficam os operadores adicionais.
CREATE TABLE IF NOT EXISTS usuarios (
  id_usuario  INT AUTO_INCREMENT PRIMARY KEY,
  id_cliente  INT NOT NULL,
  schema_name VARCHAR(64) NOT NULL,
  login       VARCHAR(64) NOT NULL,
  senha_hash  VARCHAR(255) NOT NULL,
  nome        VARCHAR(120),
  nivel       ENUM('admin','operador') DEFAULT 'operador',
  ativo       BIT DEFAULT 1,
  criado_em   DATETIME,
  UNIQUE KEY uq_usuario_login (login),
  KEY idx_cliente (id_cliente)
);

-- Trilha de auditoria do administrador da plataforma. Guarda quem fez o que
-- (criar conta, desativar, resetar senha, criar empresa).
CREATE TABLE IF NOT EXISTS admin_auditoria (
  id         BIGINT AUTO_INCREMENT PRIMARY KEY,
  id_conta   INT,                            -- admin que executou
  acao       VARCHAR(40) NOT NULL,           -- conta_criada | conta_alterada | senha_resetada | empresa_criada
  alvo       VARCHAR(120),                   -- login da conta afetada
  detalhes   TEXT,
  ip         VARCHAR(45),
  criado_em  DATETIME,
  KEY idx_conta (id_conta),
  KEY idx_data (criado_em)
);

-- Captura bruta do que o REP manda no canal iDCloud (ver docs/PROTOCOLOS.md).
-- Guardo os bytes como hex E como texto porque ainda nao sabemos se o que chega
-- e' JSON, XML, binario ou TLS. Sem isso, a primeira tentativa de descobrir o
-- protocolo se perde: o Express rejeitaria o corpo antes de ninguem ver.
-- `corte` marca onde o hex foi truncado (corpo grande demais pra guardar).
CREATE TABLE IF NOT EXISTS capturas_rep (
  id          BIGINT AUTO_INCREMENT PRIMARY KEY,
  origem      VARCHAR(45),                    -- IP de origem (Railway ve o proxy, nao o REP)
  metodo      VARCHAR(10),
  caminho     VARCHAR(255),
  cabecalhos  TEXT,                           -- JSON com os headers recebidos
  corpo_hex   MEDIUMTEXT,                     -- bytes crus em hex
  corpo_txt   MEDIUMTEXT,                     -- os mesmos bytes em latin1
  tam_bytes   INT,
  corte       TINYINT DEFAULT 0,
  criado_em   DATETIME,
  KEY idx_data (criado_em)
);

-- Integracoes (Multicom Ponto, Secullum Web, etc.) que usam a API de integracao.
-- A credencial e' server-to-server: client_id + client_secret (hash scrypt).
CREATE TABLE IF NOT EXISTS integracoes (
  id           INT AUTO_INCREMENT PRIMARY KEY,
  slug         VARCHAR(40) NOT NULL UNIQUE,     -- ex.: multicom_ponto, secullum_web
  nome         VARCHAR(120),
  escopos      TEXT,                            -- CSV/JSON de escopos permitidos
  webhook_url  VARCHAR(255),
  ativo        BIT DEFAULT 1,
  criado_em    DATETIME
);

CREATE TABLE IF NOT EXISTS integracao_credenciais (
  id             INT AUTO_INCREMENT PRIMARY KEY,
  id_integracao  INT NOT NULL,
  client_id      VARCHAR(80) NOT NULL UNIQUE,
  secret_hash    VARCHAR(255) NOT NULL,
  ativo          BIT DEFAULT 1,
  ultimo_uso     DATETIME,
  criado_em      DATETIME,
  KEY idx_int (id_integracao)
);

-- Mapeia o tenant do iZCloud (schema MySQL) ao id externo do sistema de origem.
CREATE TABLE IF NOT EXISTS integracao_tenants (
  id                  INT AUTO_INCREMENT PRIMARY KEY,
  id_integracao       INT NOT NULL,
  id_cliente          INT NOT NULL,
  schema_name         VARCHAR(64) NOT NULL,
  external_tenant_id  VARCHAR(120) NOT NULL,
  nome                VARCHAR(160),
  ativo               BIT DEFAULT 1,
  criado_em           DATETIME,
  atualizado_em       DATETIME,
  UNIQUE KEY uq_int_ext (id_integracao, external_tenant_id),
  KEY idx_cliente (id_cliente),
  KEY idx_schema (schema_name)
);

CREATE TABLE IF NOT EXISTS integracao_auditoria (
  id             BIGINT AUTO_INCREMENT PRIMARY KEY,
  id_integracao  INT,
  schema_name    VARCHAR(64),
  acao           VARCHAR(60),
  entidade       VARCHAR(40),
  id_registro    VARCHAR(80),
  detalhes       TEXT,
  ip             VARCHAR(45),
  criado_em      DATETIME,
  KEY idx_int_data (id_integracao, criado_em),
  KEY idx_schema_data (schema_name, criado_em)
);

-- MIGRACOES p/ core ja existente (rode no MySQL da nuvem, ou deixe o app
-- aplicar na subida - core.js:aplicarMigracoes() faz isso de forma idempotente):
-- CREATE TABLE contas ( id_conta INT AUTO_INCREMENT PRIMARY KEY, login VARCHAR(64) NOT NULL UNIQUE,
--   senha_hash VARCHAR(255) NOT NULL, nome VARCHAR(120), ativo BIT DEFAULT 1, criado_em DATETIME );
-- ALTER TABLE clientes
--   ADD COLUMN id_conta INT,
--   ADD COLUMN razao_social VARCHAR(160),
--   ADD COLUMN tipo_documento ENUM('CNPJ','CPF') DEFAULT 'CNPJ',
--   ADD COLUMN cei VARCHAR(20),
--   ADD COLUMN endereco VARCHAR(200),
--   ADD COLUMN responsavel_nome VARCHAR(120),
--   ADD COLUMN responsavel_cpf VARCHAR(20);
-- (Opcional) vincular empresas ja existentes a uma conta recem-criada:
--   INSERT INTO contas (login, senha_hash, nome) VALUES ('admin', '<hash>', 'Migracao');
--   UPDATE clientes SET id_conta = (SELECT id_conta FROM contas WHERE login='admin') WHERE id_conta IS NULL;
