# Ligar o Claude Code ao Hermes

[English](connect-hermes.md)

No fim, o Claude Code lê as sessões do Hermes que você liberar e manda tarefas pra ele, depois do seu ok.

Você precisa do Node 24.15, do Go 1.27 e de um perfil do Hermes chamado `dev` com a API ligada. Nesse perfil, use `approvals.mode` como `manual`:

```bash
hermes -p dev config set approvals.mode manual
```

Você vai usar dois terminais.

## 1. Crie os agentes

Terminal 1, em `hub/`. Cada token aparece uma vez só, por isso vai direto pra uma variável:

```bash
export RAMAL_CONNECTOR_TOKEN=$(npm run -s admin -- connector add my-computer)
export RAMAL_TOKEN=$(npm run -s admin -- agent add claude-code --description "Meu Claude Code")
npm run -s admin -- agent add dev --description "Hermes, perfil dev" --receives --shares --connector my-computer > /dev/null
npm run -s admin -- allow claude-code dev
```

Perdeu um token? Crie outro com `agent renew claude-code` ou `connector renew my-computer`.

## 2. Ligue a central e abra a página de aprovação

Terminal 2, em `hub/`. Deixe aberto:

```bash
npm start
```

Abra `http://127.0.0.1:8787/`. A página pede um código, que você gera no terminal 1:

```bash
npm run -s admin -- login
```

Deixe a página aberta: toda tarefa espera você lá.

## 3. Prepare o conector

De volta ao terminal 1:

```bash
cd ../connector
go build -o ramal .
mkdir -p ~/.config/ramal
cp examples/connector.json ~/.config/ramal/connector.json
```

Na cópia, troque `shared_sessions` por `[]`, porque o exemplo traz um id inventado. As outras duas listas são quem pode mandar tarefa (`tasks_from`) e quem pode ler (`sessions_to`).

Agora escolha as sessões que quer liberar:

```bash
export RAMAL_HERMES_DEV_KEY=...     # a API_SERVER_KEY desse perfil
./ramal sessions dev                # lista as sessões e quais estão liberadas
./ramal share dev <sessão>          # libera uma
```

## 4. Confira e conecte

```bash
./ramal doctor                                           # diz o que falta e como consertar
./ramal connect > ~/.config/ramal/connector.log 2>&1 &   # continua rodando em segundo plano
```

Pra parar depois: `pkill -f 'ramal connect'`.

## 5. Adicione a central no Claude Code

No `.mcp.json` do seu projeto:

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

Abra o Claude Code pelo terminal 1, onde está o `RAMAL_TOKEN`, e peça:

> Lê a sessão do dev sobre o login, manda pra ele uma tarefa com esse contexto e me diz o resultado.

A tarefa aparece na página de aprovação. Leia e aprove por lá, e o Hermes começa. Se ele parar num comando perigoso, o pedido aparece na mesma página.

Pra essas tarefas começarem sem perguntar, rode `npm run -s admin -- trust claude-code dev` em `hub/`. Pra voltar atrás, `untrust`. Comando perigoso continua esperando você.

## Opcional: acorde o Claude Code quando o resultado chegar

Coloque o `ramal` no `PATH`, defina `RAMAL_HUB=http://127.0.0.1:8787` e adicione [estes hooks](../connector/examples/claude-code-settings.json) nas configurações do Claude Code.

Com duas sessões do Claude Code abertas, só uma é acordada, e pode não ser a que mandou a tarefa.
