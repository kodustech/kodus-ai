# Kodus Code Management MCP Server

Este módulo expõe funcionalidades do `CodeManagementService` através do protocolo MCP (Model Context Protocol), permitindo que aplicações externas consumam as operações de gerenciamento de código da Kodus.

## Modelo de transporte HTTP

O endpoint HTTP MCP da Kodus roda em modo `Streamable HTTP` stateless.

## Contrato atual

- `initialize`, `notifications/initialized`, `ping` e `tools/list` funcionam sem credencial: devolvem o mesmo catálogo estático para qualquer um (o mcp-manager lista as tools de `/mcp/issues` assim).
- Todo o resto (`tools/call` acima de tudo) exige credencial, validada pelo `McpAuthGuard` (`guards/mcp-auth.guard.ts`). Uma credencial enviada é sempre validada, mesmo em descoberta.
- Credenciais aceitas: o token de serviço que o `MCPManagerService` assina para a integração first-party (JWT `iss`/`aud` `kodus-mcp-server`), ou uma Team API key (`x-team-key: kodus_…` ou `Authorization: Bearer kodus_…`) para clientes externos.
- A organização vem da credencial, não dos argumentos: o `McpToolAuthorizer` substitui `organizationId`, rejeita `teamId` de outra organização (uma team key só alcança o próprio time) e exige a capability `kodyRules:manage` para criar, editar e apagar regras ou memórias.
- O endpoint HTTP não mantém sessão entre requests.
- `GET` e `DELETE` não fazem parte do contrato exposto neste deployment; o endpoint é `POST`-only.
- O objetivo atual é previsibilidade operacional atrás de load balancer, sem reintroduzir estado local por instância.

## `/mcp/env` (Kody Runtime)

- Tools `env_up`, `env_exec`, `env_upload`, `env_validate`, `env_step`, `env_status`, `env_blockers`, `env_fix`, `env_recipe_check`, `env_recipe_guide`, `env_recipe_submit`, `env_down` (`tools/env.tools.ts`), sobre `RuntimeEnvToolsService` (`libs/runtime/api/application/env-tools.service.ts`).
- `env_recipe_guide`: as regras de escrita da receita (as mesmas do autor do Kody, `recipe-authoring-rules.ts`) mais o que o sandbox faz e o repositório não mostra; texto estático, `env:exec` ou `env:fix`, não lê o repositório. O agente do dev lê antes de escrever (`kodus env recipe guide`).
- `env_recipe_check` / `env_recipe_submit`: a receita que o agente do dev escreve com o modelo dele (`kodus env recipe`, skill `kodus-runtime-setup`). Check lê o repositório no head do branch default (os mesmos checks das submissões do Kody: `errors` o que o boot recusa, `warnings` conselho; `readAt` o commit lido; pula com aviso se o repositório não pode ser lido ou o ambiente tem vários) e não guarda nada; submit (`env:fix`, auditado) guarda a receita no ambiente e pede um setup que a sobe com os arquivos `.kodus/`, enquanto o branch default não tem receita commitada. Devolve o `setupKey`, que o `env_status` passa a responder. O alvo aceita também `repository` (`owner/name`, o que o CLI manda pelo `git remote`): um repositório conectado, no time e na lista da key, que ainda não tem ambiente é checado sem criar nada, e o primeiro submit cria o ambiente (como o Set up: linha, membership primário, modo On request) e pede um único setup, o da receita enviada, sem o Kody escrever outra antes.
- Só aceita Team API key, inclusive na descoberta (`guards/mcp-env-team-key.guard.ts`); o token de serviço (chat da Kody) recebe 403.
- Capability exata: `env:exec` para up/exec/step/down, `env:fix` para fix e recipe_submit, qualquer das duas para status e blockers; o repo do objeto precisa estar em `config.repositoryIds` da chave. Fora disso: 404, e nada chega à célula (S-46).
- `env_status` devolve o `EnvironmentHealth` (docs §5: estado, boots de setup dos últimos 7 dias, taxa, p50 até ready, imagem, célula, blockers por assinatura) calculado na API por `environmentHealthOf` sobre o registro de setup que o Runtime guarda (`runtime_environment_setups`, lido só-leitura por `kodus_runtime_reader` e filtrado pela org da chave). Não chama a célula; registro de outra org lê `not_set_up`.
- `env_exec` não espera o comando: devolve o `stepId`, lido depois com `env_step`. Cota por chave e por org e auditoria de cada chamada (`GET /runtime/audit?kind=env_exec`).
- Responde JSON (não SSE). As tools chamam o listener `env-session` do runtime-worker (`API_RUNTIME_ENV_SESSION_URL`), assinado com chave derivada de `API_RUNTIME_SECRET_SEAL_KEY`.

## Observabilidade e performance

- Cada request MCP gera logs canônicos de início e fim com `method`, `path`, `jsonrpcMethod`, `toolName`, `organizationId`, `teamId`, `statusCode`, `latencyMs` e `instanceId` quando aplicável.
- A execução de tools continua registrando invocação, sucesso e falha no nível do tool.
- As factories MCP permanecem stateless, mas agora cacheiam apenas a metadata estática dos tools (`name`, `description`, schemas transformados e annotations) para evitar recomputação de schema a cada `POST`.
- `McpServer` e `StreamableHTTPServerTransport` continuam sendo criados por request; nenhum estado conectado do protocolo é reutilizado.

- Cada `POST /mcp` cria um `McpServer` e um `StreamableHTTPServerTransport` novos, válidos apenas durante aquela requisição.
- O servidor não mantém `Mcp-Session-Id` em memória entre requests.
- `GET /mcp` e `DELETE /mcp` retornam `405 Method Not Allowed`.
- As rotas são `@Public()` em relação ao guard de sessão de usuário; a autenticação delas é o `McpAuthGuard`.
- Esse desenho evita afinidade de sessão no load balancer e funciona corretamente com múltiplas instâncias ECS/EC2 atrás de ALB.

Esse comportamento é intencional. No fluxo interno da Kodus, contexto de tenant e autenticação trafegam na credencial do request. Não há dependência funcional de sessão MCP para executar `initialize`, `tools/list`, `tool/call` e `ping`.

## Funcionalidades Disponíveis

### Tools MCP Expostos

#### Code Management Tools
1. **`list_repositories`** - Lista repositórios da plataforma configurada (GitHub, GitLab, Azure Repos)
2. **`list_pull_requests`** - Lista pull requests com filtros avançados
3. **`list_commits`** - Lista commits de repositórios específicos
4. **`get_pull_request_details`** - Obtém detalhes específicos de um pull request
5. **`get_repository_files`** - Lista arquivos de um repositório com filtros

#### Kody Issues Management Tools
6. **`KODUS_CREATE_KODY_ISSUE`** - Cria uma nova issue manualmente
7. **`KODUS_LIST_KODY_ISSUES`** - Lista issues com filtros opcionais
8. **`KODUS_GET_KODY_ISSUE_DETAILS`** - Obtém detalhes de uma issue específica
9. **`KODUS_UPDATE_KODY_ISSUE_STATUS`** - Atualiza o status de uma issue
10. **`KODUS_UPDATE_KODY_ISSUE_CATEGORY`** - Atualiza a categoria/label de uma issue
11. **`KODUS_DELETE_KODY_ISSUE`** - Fecha/descarta uma issue

## Uso

### Iniciar o MCP Server

```bash
# Via script npm
npm run mcp:server

# Ou diretamente
yarn mcp:server
```

### Configuração do Cliente MCP

Para consumir este servidor MCP via HTTP:

```typescript
import { createMCPAdapter } from '@libs/mcp-server/mcp-adapter';

const mcpAdapter = createMCPAdapter({
  servers: [
    {
      name: 'kodus-code-management',
      type: 'http',
      url: 'https://<your-api-host>/mcp',
      headers: { 'x-team-key': 'kodus_...' }
    }
  ]
});
```

Clientes externos (Cursor, Claude Desktop etc.) usam o mesmo header com uma Team API key gerada em *Organization → CLI keys*. Para as tools que escrevem Kody Rules, a key precisa da capability `kodyRules:manage`. Sem credencial, `tools/call` responde `401`.

O client `StreamableHTTPClientTransport` do SDK funciona com esse modelo porque:

- faz `GET` opcional para SSE e trata `405` como comportamento esperado;
- só passa a enviar `Mcp-Session-Id` se o servidor tiver retornado esse header no `initialize`;
- em modo stateless, como o servidor não devolve `Mcp-Session-Id`, não há afinidade entre requests.

### Exemplos de Uso dos Tools

`organizationId` nos exemplos é opcional: o servidor usa o da credencial e rejeita um valor diferente.

#### 1. Listar Repositórios

```json
{
  "name": "list_repositories",
  "arguments": {
    "organizationId": "uuid-da-organizacao",
    "teamId": "uuid-do-time",
    "filters": {
      "language": "typescript",
      "archived": false,
      "private": true
    }
  }
}
```

#### 2. Listar Pull Requests

```json
{
  "name": "list_pull_requests", 
  "arguments": {
    "organizationId": "uuid-da-organizacao",
    "teamId": "uuid-do-time",
    "filters": {
      "state": "open",
      "repository": "my-repo",
      "author": "developer",
      "startDate": "2024-01-01",
      "endDate": "2024-12-31"
    }
  }
}
```

#### 3. Listar Commits

```json
{
  "name": "list_commits",
  "arguments": {
    "organizationId": "uuid-da-organizacao", 
    "teamId": "uuid-do-time",
    "repository": {
      "id": "repo-id",
      "name": "repo-name"
    },
    "filters": {
      "since": "2024-01-01",
      "until": "2024-12-31",
      "author": "developer@example.com",
      "branch": "main"
    }
  }
}
```

#### 4. Detalhes de Pull Request

```json
{
  "name": "get_pull_request_details",
  "arguments": {
    "organizationId": "uuid-da-organizacao",
    "teamId": "uuid-do-time",
    "repository": {
      "id": "repo-id",
      "name": "repo-name"
    },
    "prNumber": 123
  }
}
```

#### 5. Arquivos do Repositório

```json
{
  "name": "get_repository_files",
  "arguments": {
    "organizationId": "uuid-da-organizacao",
    "teamId": "uuid-do-time",
    "repository": "my-repo",
    "organizationName": "my-org",
    "branch": "main",
    "filePatterns": ["*.ts", "*.js"],
    "excludePatterns": ["node_modules/**"],
    "maxFiles": 500
  }
}
```

#### 6. Criar Kody Issue

```json
{
  "name": "KODUS_CREATE_KODY_ISSUE",
  "arguments": {
    "organizationId": "uuid-da-organizacao",
    "title": "Memory leak in user service",
    "description": "Detailed description of the issue",
    "filePath": "src/services/user.service.ts",
    "language": "typescript",
    "label": "bug",
    "severity": "high",
    "repository": {
      "id": "repo-id",
      "name": "my-repo"
    },
    "owner": {
      "gitId": "user123",
      "username": "johndoe"
    },
    "reporter": {
      "gitId": "reporter456",
      "username": "janedoe"
    }
  }
}
```

**Note**: `owner` and `reporter` are optional. If `reporter` is not provided, defaults to Kody-MCP.

#### 7. Listar Kody Issues

```json
{
  "name": "KODUS_LIST_KODY_ISSUES",
  "arguments": {
    "organizationId": "uuid-da-organizacao",
    "repositoryName": "my-repo",
    "severity": "high",
    "label": "bug"
  }
}
```

All filters are optional.

#### 8. Detalhes de Kody Issue

```json
{
  "name": "KODUS_GET_KODY_ISSUE_DETAILS",
  "arguments": {
    "organizationId": "uuid-da-organizacao",
    "issueId": "issue-uuid"
  }
}
```

#### 9. Atualizar Status de Issue

```json
{
  "name": "KODUS_UPDATE_KODY_ISSUE_STATUS",
  "arguments": {
    "issueId": "issue-uuid",
    "status": "resolved"
  }
}
```

Valid statuses: `open`, `resolved`, `dismissed`

#### 10. Atualizar Categoria de Issue

```json
{
  "name": "KODUS_UPDATE_KODY_ISSUE_CATEGORY",
  "arguments": {
    "issueId": "issue-uuid",
    "label": "performance"
  }
}
```

#### 11. Deletar/Fechar Issue

```json
{
  "name": "KODUS_DELETE_KODY_ISSUE",
  "arguments": {
    "issueId": "issue-uuid"
  }
}
```

This sets the issue status to `dismissed`.

## Arquitetura

- `libs/mcp-server/controllers/*.controller.ts`: endpoints HTTP MCP.
- `libs/mcp-server/services/*-factory.ts`: constroem `McpServer` + `StreamableHTTPServerTransport({ sessionIdGenerator: undefined })`.
- `libs/mcp-server/services/*-server.service.ts`: coordenam o ciclo de vida por request, logging e cleanup.
- `libs/mcp-server/tools/*`: catálogo de tools expostos no protocolo.

## Quando não usar esse modelo

Se no futuro a Kodus precisar de:

- SSE iniciado por `GET`,
- resumability com `Last-Event-ID`,
- notificações servidor -> cliente fora do ciclo do `POST`,
- sessões longas com estado no transport,

o endpoint HTTP terá que voltar a um modo stateful com storage ou roteamento distribuído. Nesse cenário, memória local por instância não é suficiente atrás de load balancer.

## Tecnologias

- **`@modelcontextprotocol/sdk`** - SDK oficial do MCP v1.13.2
- **`@nestjs/common`** - Framework NestJS
- **`CodeManagementService`** - Serviço interno da Kodus
- **TypeScript** - Type safety completo

## Características

### Segurança
- Validação rigorosa via JSON Schema
- Tratamento robusto de erros com `McpError`
- Logging estruturado com NestJS Logger
- Isolamento por organização/equipe

### Performance
- Response padronizado com contadores
- Filtros avançados para reduzir payload
- Timeouts e graceful shutdown

### Observabilidade
- Logs detalhados de execução
- Métricas de sucesso/erro
- Status dos tools via `ListToolsRequestSchema`

## Response Format

Todos os tools retornam dados no formato padrão:

```json
{
  "success": true,
  "count": 25,
  "data": [/* array de resultados */]
}
```

## Extensão

Para adicionar novos tools:

1. **Definir Tool Schema**:
```typescript
{
  name: 'new_tool',
  description: 'Tool description',
  inputSchema: {
    type: 'object',
    properties: { /* definir props */ },
    required: ['requiredProp']
  }
}
```

2. **Adicionar Handler**:
```typescript
case 'new_tool':
  return await this.handleNewTool(args);
```

3. **Implementar Método**:
```typescript
private async handleNewTool(args: any): Promise<CallToolResult> {
  const result = await this.codeManagementService.someMethod(args);
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        success: true,
        count: result.length,
        data: result
      }, null, 2)
    } as TextContent]
  };
}
```

## Suporte a Plataformas

O MCP Server funciona com todas as plataformas suportadas pela Kodus:
- ✅ **GitHub** 
- ✅ **GitLab**
- ✅ **Azure Repos**
- ✅ **Bitbucket** (via factory pattern)
