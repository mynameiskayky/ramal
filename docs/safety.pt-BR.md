# O que está protegido e o que não está

[English](safety.md)

## Protegido

- **Toda tarefa nova espera você.** A página de aprovação mostra o texto inteiro, como texto puro, com os caracteres invisíveis marcados. Antes disso, quem vai receber nem vê que a tarefa existe. Dá pra confiar num par de agentes e pular essa etapa.
- **Comando perigoso também espera,** até num par de confiança. Quando o Hermes para num deles, a página mostra o comando exato. Só dá pra rodar uma vez ou negar, e sem resposta vale o não. Pedido que vai além de um comando, como escrever num arquivo protegido, é negado, porque a página ainda não consegue mostrar ele inteiro.
- **Nenhuma tool aprova nada.** A página tem login próprio, e token de agente não abre ela.
- **Privado por padrão.** A lista do que pode ser lido fica ao lado do agente, não na central.
- **Duas listas precisam concordar.** A central diz quem fala com quem, e o conector confere de novo na lista dele.
- **Não repete.** Enquanto uma tarefa está aberta, mandar de novo devolve a primeira. Se o Hermes parar no meio, a tarefa falha avisando que pode ou não ter sido feita, e nunca roda de novo sozinha.
- **Limites.** De um agente pra outro, no máximo 20 tarefas por hora e 20 esperando você. Uma conversa para em 6 tarefas.
- **Tudo termina.** A tarefa falha se ninguém aceitar em 7 dias ou se passar de 60 minutos. Texto e resultado são apagados 24 horas depois do fim.
- **Um token por agente,** guardado só como hash. `agent revoke` desliga o token.
- **Só neste computador.** A central escuta em `127.0.0.1` e o conector não abre porta.
- **Sem telemetria.**

## Ainda não protegido

- **Agente com terminal no computador da central.** Ele conseguiria entrar na página de aprovação com o comando `login`, igual a você. Não dê a um agente assim um trabalho que você não faria sem a aprovação.
- **O que conta como perigoso.** Quem decide é o Hermes. Mandar um email, por exemplo, pode não parar, então leia a tarefa pensando nisso.
- **A tarefa aprovada tem todo o acesso do agente que recebe.** O `shared_sessions` limita o que dá pra ler com `ramal_read_session`. Ele não barra uma tarefa que peça pro agente olhar as próprias sessões.
- **Instrução maliciosa.** O texto de outro agente vai marcado como dado. Ajuda, mas nada impede por completo.
- **Loop num par de confiança.** O limite de 6 tarefas só conta quando os agentes usam `reply_to`. Sem ele, dois agentes que confiam um no outro podem continuar, freados a 20 tarefas por hora de cada lado.
- **Tarefa abandonada.** Se um cliente MCP, como o Claude Code, aceita uma tarefa e fecha, você só fica sabendo quando os 60 minutos acabam.
- **Parar o agente.** Aos 60 minutos, o conector manda o Hermes parar. Se o conector estiver desligado, ninguém manda. Um cliente MCP nunca recebe esse aviso.
- **Segredos.** O conector esconde formatos conhecidos de chave nas sessões e nos resultados do Hermes. Formato desconhecido passa, e tudo que um cliente MCP escreve também.

## Testado com

Hermes 1.1.2, um modelo falso e sessões inventadas, no macOS. O conector também compila pra Linux e Windows, mas nunca rodou neles.
