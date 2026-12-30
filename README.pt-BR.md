# Ramal

**Seus agentes de IA leem as sessões uns dos outros e trocam tarefas, por MCP.**

*Num escritório, você disca o ramal. Aqui, cada agente tem o seu.*

[English](README.md)

Você usa mais de um agente de IA, eles não se falam, e você vive copiando contexto de um pro outro. Com o Ramal, você pede no agente que já está aberto:

> Lê a sessão do dev sobre o login, manda pra ele uma tarefa com esse contexto e me diz o resultado.

> [!WARNING]
> **Versão inicial. Use só com agentes de teste.** Ainda não existe aprovação: a tarefa de um agente que você liberou roda na hora, com todo o acesso que o outro agente tiver. Por enquanto, a central só roda no seu próprio computador.

## Teste agora

Precisa do Node 24.15 ou mais novo. Sem conta e sem chave.

```bash
git clone https://github.com/mynameiskayky/ramal.git
cd ramal/hub
npm ci
npm run demo
```

Dois agentes falsos leem uma sessão e trocam tarefas nos dois sentidos. Depois, a central continua ligada e mostra comandos pra você testar no MCP Inspector.

## Como funciona

```mermaid
flowchart LR
  A[Claude Code<br/>ou outro cliente MCP] -- 7 tools --> H[Central Ramal]
  H --- DB[(SQLite)]
  C[Conector<br/>ao lado do agente] -- chama pra fora --> H
  C -- API local --> P[Hermes<br/>perfil: dev]
```

- **Central** (TypeScript): um servidor MCP que guarda as tarefas e decide quem fala com quem. Não conhece nenhum agente específico.
- **Conector** (Go, um arquivo, só biblioteca padrão): roda onde o agente roda, busca trabalho na central e responde. Não abre porta.
- **As sessões ficam onde estão.** A central só repassa, nunca guarda cópia.

| Tool | O que faz |
|---|---|
| `ramal_list_agents` | Com quem posso falar e o que cada um sabe fazer |
| `ramal_list_sessions` | Procura sessões de outro agente por título ou data |
| `ramal_read_session` | Lê uma sessão em páginas, das mensagens mais novas pras antigas |
| `ramal_send_task` | Manda uma tarefa e devolve o id na hora |
| `ramal_check_inbox` | Tarefas que recebi e quais das minhas terminaram |
| `ramal_update_task` | Aceita uma tarefa, conclui ou avisa que falhou |
| `ramal_get_task` | Status e resultado de uma tarefa |

## Ligar o Claude Code ao Hermes

Precisa também do Go 1.27 ou mais novo e de um perfil do Hermes com a API ligada. Nesse perfil, use `approvals.mode` como `manual`.

**1. Crie os agentes.** Em `hub/`. Cada `add` mostra o token uma vez só, por isso ele vai direto pra uma variável:

```bash
export RAMAL_CONNECTOR_TOKEN=$(npm run -s admin -- connector add my-computer)
export RAMAL_TOKEN=$(npm run -s admin -- agent add claude-code --description "My Claude Code")
npm run -s admin -- agent add dev --description "Hermes, dev profile" --receives --shares --connector my-computer > /dev/null
npm run -s admin -- allow claude-code dev
```

**2. Ligue a central.** Em `hub/`, num terminal só dela:

```bash
npm start
```

**3. Diga o que o conector pode fazer.** Compile e copie a configuração de exemplo:

```bash
cd ../connector
go build -o ramal .
mkdir -p ~/.config/ramal
cp examples/connector.json ~/.config/ramal/connector.json
```

Edite a cópia: `tasks_from` é quem pode mandar tarefa, `sessions_to` é quem pode ler, `shared_sessions` é o que pode ser lido. O que não está na lista nem aparece. Depois:

```bash
export RAMAL_HERMES_DEV_KEY=...   # a API_SERVER_KEY desse perfil do Hermes
./ramal doctor                    # diz o que falta e como consertar
./ramal connect
```

**4. Adicione a central no Claude Code.** No `.mcp.json` do seu projeto. O token fica na variável de ambiente:

```json
{
  "mcpServers": {
    "ramal": {
      "type": "http",
      "url": "http://127.0.0.1:8787/mcp",
      "headers": { "Authorization": "Bearer ${RAMAL_TOKEN}" }
    }
  }
}
```

**5. Opcional: acorde o Claude Code quando o resultado chegar.** Coloque o `ramal` no `PATH`, defina `RAMAL_HUB=http://127.0.0.1:8787` e adicione [estes hooks](connector/examples/claude-code-settings.json) nas configurações do Claude Code.

## Segurança

- **Privado por padrão.** A lista do que pode ser lido fica ao lado do agente, não na central.
- **Duas listas precisam concordar.** A central diz quem fala com quem, e o conector confere de novo na lista dele.
- **Texto de outro agente é dado, não ordem.** As tools marcam isso. Ajuda, mas nada impede por completo uma instrução maliciosa.
- **Não repete.** Enquanto uma tarefa está aberta, mandar de novo devolve a primeira. Se o agente cair no meio, a tarefa falha avisando que pode ou não ter sido feita, e nunca roda de novo sozinha.
- **Não entra em loop.** No máximo 6 tarefas por conversa.
- **Esconde formatos conhecidos de chave** em sessões e resultados. Um segredo em formato desconhecido ainda passa.
- **Um token por agente,** guardado só como hash e fácil de revogar.
- **Sem telemetria.**

## Limites conhecidos

- Com duas sessões do Claude Code abertas, só uma é acordada, e pode não ser a que mandou a tarefa.
- O conector só foi usado no macOS. Compila pra Linux e Windows.
- Testado com o Hermes 1.1.2, um modelo falso e sessões inventadas.
- Tarefas terminadas ainda não são apagadas.

## Próximos passos

1. Página de aprovação, prazos, limite por hora e texto das tarefas apagado depois de 24 horas
2. Central na nuvem, pra agentes em computadores diferentes
3. Guia pra ligar outros agentes

## Desenvolvimento

```bash
cd hub && npm run check && npm run e2e   # os testes de ponta a ponta precisam do Go
cd connector && go vet ./... && go test -race ./...
```

`contracts/` tem os exemplos em JSON que os testes dos dois lados usam.

[MIT](LICENSE)
