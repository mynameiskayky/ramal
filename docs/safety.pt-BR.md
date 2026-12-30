# O que está protegido e o que não está

[English](safety.md)

## Protegido

- **Privado por padrão.** A lista do que pode ser lido fica ao lado do agente, não na central.
- **Duas listas precisam concordar.** A central diz quem fala com quem, e o conector confere de novo na lista dele.
- **Não repete.** Enquanto uma tarefa está aberta, mandar de novo devolve a primeira. Se o Hermes parar no meio, a tarefa falha avisando que pode ou não ter sido feita, e nunca roda de novo sozinha.
- **Um token por agente,** guardado só como hash. `agent revoke` desliga o token.
- **Só neste computador.** A central escuta em `127.0.0.1` e o conector não abre porta.
- **Sem telemetria.**

## Ainda não protegido

- **A tarefa tem todo o acesso do agente que recebe.** O `shared_sessions` limita o que dá pra ler com `ramal_read_session`. Ele não barra uma tarefa que peça pro agente olhar as próprias sessões.
- **Instrução maliciosa.** O texto de outro agente vai marcado como dado. Ajuda, mas nada impede por completo.
- **Loops.** Uma conversa para em 6 tarefas, mas só se os agentes usarem `reply_to`. Uma tarefa sem ele começa outra conversa.
- **Tarefa abandonada.** Se um cliente MCP, como o Claude Code, aceita uma tarefa e fecha, ela continua aberta.
- **Segredos.** O conector esconde formatos conhecidos de chave nas sessões e nos resultados do Hermes. Formato desconhecido passa, e tudo que um cliente MCP escreve também.
- **Texto guardado.** A central mantém o texto e o resultado das tarefas terminadas no arquivo SQLite dela.

## Testado com

Hermes 1.1.2, um modelo falso e sessões inventadas, no macOS. O conector também compila pra Linux e Windows, mas nunca rodou neles.
