# Relay da Verity Nexus

Servidor pequeno que faz duas coisas:

1. **Liga o site ao Minecraft.** Repassa mensagens entre quem se conecta como
   `role=site` e quem se conecta como `role=game`, desde que usem a mesma sala
   (`room`) e o token certo. Não entende o conteúdo das mensagens.
2. **Repassa chamadas de IA** (`POST /ai`) para o modo nuvem do site
   (Groq, OpenRouter...). Assim a chave de API não esbarra em bloqueio de CORS.

## Segurança (leia antes de publicar)

Tudo exige o **token do relay**. Sem ele, ninguém conecta nem usa a IA.

| Proteção | Como funciona |
|---|---|
| Token obrigatório | WebSocket: `?token=...`. `/ai`: cabeçalho `x-relay-token`. Comparação em tempo constante. |
| Token errado | Conexão recusada (código 4003). Depois de 10 erros em 10 min o IP leva 429. |
| Limite de uso | `/ai`: 20 chamadas/min por IP. WebSocket: 30 conexões/min por IP. |
| Provedores permitidos | `/ai` só fala com: `api.groq.com`, `openrouter.ai`, `api.openai.com`, `generativelanguage.googleapis.com`, `api.together.xyz`, `api.mistral.ai`. Só https, sem porta nem usuário na URL. |
| Entrada validada | Corpo até 200 KB, no máximo 60 mensagens, modelo com caracteres seguros, `max_tokens` até 1024. |
| Salas | Código de 4 a 64 letras, números, `-` ou `_`. Máximo de 200 salas. Mensagens até 64 KB. |
| Conexões mortas | O servidor faz ping a cada 30 s e derruba quem não responde. |
| CORS | Por padrão aceita qualquer origem (o token já protege). Defina `ALLOWED_ORIGINS` para aceitar só o seu site. |

A chave de API **não é guardada** no relay: ela chega no pedido, é repassada ao
provedor e esquecida.

### Variáveis de ambiente

| Nome | Para quê | Padrão |
|---|---|---|
| `RELAY_TOKEN` | **A senha.** Use algo longo e aleatório (veja abaixo). | gerado a cada start (aparece nos logs) |
| `ALLOWED_ORIGINS` | Sites autorizados no `/ai`, separados por vírgula. Ex.: `https://lambent-puppy-2e71cb.netlify.app` | qualquer |
| `AI_ALLOWED_HOSTS` | Provedores extras permitidos, separados por vírgula | vazio |
| `AI_RATE_PER_MIN` | Chamadas `/ai` por minuto por IP | 20 |
| `WS_RATE_PER_MIN` | Conexões WebSocket por minuto por IP | 30 |
| `TRUST_PROXY_HOPS` | Quantos proxies confiáveis existem na frente (Render = 1) | 1 |

Para gerar um token: `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`

Se você **não** definir `RELAY_TOKEN`, o servidor cria um temporário e mostra nos
logs, mas ele muda a cada reinicialização (no plano grátis isso acontece
sempre). Defina o seu.

## Como colocar no ar de graça (Render.com)

1. Crie uma conta em render.com (dá pra entrar com o GitHub).
2. Suba esta pasta `relay-server` para um repositório no GitHub.
3. No Render: **New > Web Service**, aponte pro repositório.
4. Ambiente **Node**. Build: `npm install`. Start: `npm start`. Plano **Free**.
5. Em **Environment**, adicione `RELAY_TOKEN` (e, de preferência,
   `ALLOWED_ORIGINS` com o endereço do seu site no Netlify).
6. Quando terminar, o Render dá um endereço `https://verity-relay-xxxx.onrender.com`.
   Para o site e o conector use o mesmo, trocando `https://` por `wss://`.

No plano grátis o servidor "dorme" depois de um tempo sem uso e leva alguns
segundos pra acordar na próxima conexão. O site e o conector tentam de novo
sozinhos.

## Rodar no seu PC (teste)

```
npm install
RELAY_TOKEN=meu-token npm start        # Windows (PowerShell): $env:RELAY_TOKEN="meu-token"; npm start
```

Escuta em `ws://localhost:8080` (sem "s": local não tem certificado). Nesse caso
o site também precisa estar em `http://localhost` (veja o LEIA-ME principal).

## Mensagens (para quem for adaptar o add-on)

Conexão: `wss://ENDERECO/?room=SALA&role=site|game&token=TOKEN`

| Tipo | Sentido | Campos |
|---|---|---|
| `presence` | relay → ambos | `role`, `state` (`online`/`offline`) |
| `chat` | jogo → site | `id`, `player`, `text`, `karma` (0-100), `demon` |
| `query` | site → jogo | `id`, `action` (`get_coords`, `get_own_coords`, `get_dimension`) |
| `query_result` | jogo → site | `id`, `result` (texto) |
| `reply` | site → jogo | `id`, `message`, `karma_change`, `actions` |
