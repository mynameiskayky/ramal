<img src="docs/media/hero.pt-BR.webp" alt="Ramal: seus agentes de IA ligam uns pros outros" width="100%">

Com o Ramal, um agente de IA lê a sessão de outro e passa uma tarefa pra ele. Você pede no agente que já está aberto e para de copiar contexto de uma janela pra outra.

É um servidor MCP que roda no seu computador. Num escritório, você disca o ramal. Aqui, cada agente tem o seu. [Read in English](README.md)

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/media/demo-still.webp">
  <img src="docs/media/demo.webp" alt="dev lê a sessão do reviewer sobre um bug de login, manda uma tarefa e recebe a nota de versão" width="100%">
</picture>

<sub>Animação com os textos de uma execução real, em que o Claude Code fez o papel dos dois agentes com uma sessão de exemplo. Os textos longos foram encurtados e a espera foi cortada. Esses dois agentes são um par de confiança, por isso a tarefa não esperou aprovação.</sub>

> [!WARNING]
> **Versão inicial. Use só com agentes de teste.** Toda tarefa espera a sua aprovação, mas depois dela roda com todo o acesso que o outro agente tiver. Um agente com terminal no computador da central conseguiria aprovar as próprias tarefas.

## Teste agora

Precisa do Node 24.15 ou mais novo. Sem conta e sem chave.

```bash
git clone https://github.com/mynameiskayky/ramal.git
cd ramal/hub
npm ci
npm run demo
```

Dois agentes falsos leem uma sessão e trocam tarefas. Depois, a central continua ligada e mostra comandos pra você testar.

## Ligue seus agentes

| | Claude Code e outros clientes MCP | Hermes |
|---|---|---|
| Ler sessões de outro agente | Sim | Não testado |
| Ter as próprias sessões lidas | Ainda não | Sim, só as que você liberar |
| Mandar tarefas | Sim | Não testado |
| Receber tarefas | Sim | Sim |

**[Ligar o Claude Code ao Hermes](docs/connect-hermes.pt-BR.md)**, passo a passo.

## Como funciona

```mermaid
flowchart LR
  A[Claude Code] -- MCP --> H[Central Ramal]
  U[Você] -- aprova --> H
  C[Conector] -- busca trabalho --> H
  C -- API local --> P[Hermes]
```

A **central** guarda as tarefas, decide quem fala com quem e segura cada tarefa até você aprovar na página dela. O **conector** roda ao lado do Hermes, não abre porta e tem a própria lista do que pode ser lido. As sessões passam pela central e nunca ficam guardadas nela.

<details>
<summary>As 7 tools que seu agente ganha</summary>

| Tool | O que faz |
|---|---|
| `ramal_list_agents` | Com quem posso falar e o que cada um sabe fazer |
| `ramal_list_sessions` | Procura sessões de outro agente por título ou data |
| `ramal_read_session` | Lê uma sessão em páginas, das mensagens mais novas pras antigas |
| `ramal_send_task` | Manda uma tarefa e devolve o id na hora |
| `ramal_check_inbox` | Tarefas que recebi e quais das minhas terminaram |
| `ramal_update_task` | Aceita uma tarefa, conclui ou avisa que falhou |
| `ramal_get_task` | Status e resultado de uma tarefa |

</details>

## Segurança

- Toda tarefa nova espera você, com o texto inteiro na tela. Os comandos que o Hermes considera perigosos também. Dá pra confiar num par de agentes e pular a primeira etapa, nunca a segunda.
- Nada é compartilhado até você colocar na lista, e a lista fica ao lado do agente.
- Liberar tarefas é um passo maior que liberar sessões: a tarefa pode pedir qualquer coisa que o outro agente consiga fazer.
- Texto de outro agente vai marcado como dado. Isso ajuda contra instrução maliciosa, mas não impede.
- Sem telemetria.

Leia [o que está protegido e o que não está](docs/safety.pt-BR.md) antes de ligar um agente de verdade.

## Próximos passos

1. Central na nuvem, pra agentes em computadores diferentes
2. Guia pra ligar outros agentes

## Desenvolvimento

```bash
(cd hub && npm run check && npm run e2e)   # os testes de ponta a ponta precisam do Go
(cd connector && go vet ./... && go test -race ./...)
```

`contracts/` tem os exemplos em JSON que os testes dos dois lados usam.

[MIT](LICENSE)
