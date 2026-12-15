---
description: Trate ofertas de chamadas recebidas — aceite ou rejeite e transicione para uma chamada ativa.
icon: phone-incoming
---

# Chamadas Recebidas

Quando uma chamada chega em qualquer dispositivo conectado, a instância `Wavoip` emite um evento `"offer"` com um objeto `Offer`. Você tem uma janela limitada para aceitar ou rejeitar antes que a oferta expire.

---

## Recebendo uma oferta

```typescript
wavoip.on("offer", async (offer) => {
    console.log("Chamada recebida de", offer.peer.phone)

    const { call, err } = await offer.accept()
    if (err) {
        console.error("Falha ao aceitar:", err)
        return
    }

    // call agora é um CallActive
    call.on("ended", () => console.log("Chamada encerrada"))
})
```

---

## Propriedades do Offer

| Propriedade                       | Tipo            | Descrição                                               |
| --------------------------------- | --------------- | ------------------------------------------------------- |
| `id`                              | `string`        | Identificador único da chamada.                         |
| `type`                            | `CallType`      | `"OFFICIAL"` ou `"UNOFFICIAL"`. O transporte segue a oferta do servidor; depois de aceitar, veja `transportKind` no `CallActive`. |
| `direction`                       | `CallDirection` | Sempre `"INCOMING"` para ofertas.                       |
| `peer`                            | `CallPeer`      | Telefone, nome de exibição e foto de perfil do chamador.|
| `deviceToken`                     | `string`        | Token do dispositivo que recebeu a chamada.             |
| `status`                          | `CallStatus`    | Estado atual da chamada (ex: `"CALLING"`). Acompanha os eventos do servidor: dentro de qualquer handler já traz o valor novo. |
| ~~`device_token`~~ **(deprecated)** | `string`      | **Use `deviceToken` no lugar.** Acesso emite `console.warn` único. |

---

## Métodos

### `accept()`

Aceita a chamada. Inicia a captura de áudio e retorna um objeto de chamada ativa.

```typescript
const { call, err } = await offer.accept()
// call: CallActive | null
// err:  string | null
```

Enquanto a oferta toca, o servidor pode trocar a mídia dela (por exemplo, de WebRTC para o relay, se a perna WebRTC cair antes do atendimento). A troca acontece no mesmo `Offer`, sem um segundo evento `offer`: o `accept()` usa a mídia mais recente. Um `accept()` já em andamento segue com a mídia que tinha, e um segundo `accept()` no mesmo `Offer` devolve `err`.

`err` vem preenchido, e a mídia já liberada, quando o servidor recusa o atendimento, quando a confirmação dele não chega em 10 segundos (`ACK_TIMEOUT`, e então o SDK também manda encerrar a chamada no servidor) ou quando a chamada termina enquanto o atendimento é confirmado.

{% hint style="warning" %}
`accept()` solicita permissão de microfone se ainda não concedida. Certifique-se de chamá-la a partir de um contexto de gesto do usuário (clique em botão, etc.) para evitar restrições de política de autoplay do navegador.
{% endhint %}

---

### `reject()`

Rejeita a chamada.

```typescript
const { err } = await offer.reject()
```

---

## Eventos

Assine com `offer.on(evento, callback)`. Retorna uma função `Unsubscribe`.

| Evento               | Payload             | Descrição                                                                                                       |
| -------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------- |
| `acceptedElsewhere`  | —                   | Outro cliente (aba/dispositivo) aceitou a chamada.                                                              |
| `rejectedElsewhere`  | —                   | Outro cliente rejeitou a chamada.                                                                               |
| `unanswered`         | —                   | Oferta expirou sem resposta.                                                                                    |
| `ended`              | —                   | Chamada encerrada antes de ser atendida — inclusive quando **o chamador desistiu**. É este evento que desfaz a oferta. |
| `status`             | `CallStatus`        | Status da chamada mudou.                                                                                        |
| `iceDiagnostics`     | `IceDiagnostics`    | Diagnóstico da coleta ICE relativa à oferta (quando houver gathering antes do `accept`).                        |
| `connectivityIssue`  | `ConnectivityIssue` | Problema de conectividade detectado durante a oferta. Veja [Tipos → Diagnóstico ICE](../types.md#diagnostico-ice).|

{% hint style="info" %}
Quando o chamador desiste antes de você atender, o `status` chega como `CANCELLED`
**imediatamente antes** do `ended`, e `offer.status` já o traz dentro do handler:

```typescript
offer.on("ended", () => hideIncomingCall(offer.status))
```

Sempre pare o toque e limpe a interface no `ended` — ele é o único evento terminal da
oferta, qualquer que tenha sido o desfecho, e nada é emitido depois dele.
{% endhint %}

```typescript
offer.on("acceptedElsewhere", () => {
    console.log("Chamada atendida em outro lugar")
})

offer.on("unanswered", () => {
    console.log("Ninguém atendeu")
})
```

---

## Exemplo completo

```typescript
wavoip.on("offer", async (offer) => {
    const { peer } = offer

    // Exibir interface de chamada recebida
    showIncomingCallUI({
        name: peer.displayName ?? peer.phone,
        avatar: peer.profilePicture ?? undefined,
        onAccept: async () => {
            const { call, err } = await offer.accept()
            if (err) return showError(err)

            handleActiveCall(call)
        },
        onReject: () => offer.reject(),
    })

    offer.on("acceptedElsewhere", hideIncomingCallUI)
    offer.on("unanswered", hideIncomingCallUI)
    offer.on("ended", hideIncomingCallUI)
})
```

Após `accept()` resolver, veja [Chamada Ativa](active.md) para gerenciar a chamada em andamento.
