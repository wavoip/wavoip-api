---
description: Adicione @wavoip/wavoip-api ao seu projeto.
icon: download
---

# Instalação

## Requisitos

* Um navegador moderno com suporte a WebRTC e `Promise.withResolvers` (Chrome 119+, Firefox 121+, Safari 17.4+)
* Saída UDP liberada da rede do usuário até os servidores de mídia da Wavoip: o áudio WebRTC vai por UDP e ainda não há TURN para contornar uma rede que bloqueie UDP
* Um token de dispositivo Wavoip — obtido no [painel de controle Wavoip](https://wavoip.com)

{% hint style="warning" %}
**Relay WebSocket depreciado para chamadas não oficiais.** A partir da 2.9.0, o SDK oferece WebRTC também na chamada não oficial. O relay WebSocket (`transportKind === "ws"`) terá suporte **até o fim de fevereiro de 2027** e depois será desligado. Até lá, quem escolhe o transporte é o dispositivo: mesmo com o SDK oferecendo WebRTC, ele ainda pode responder com o relay. O SDK também cai no relay quando o navegador não consegue criar a oferta WebRTC. Versões anteriores à 2.9.0 usam só o relay e param de funcionar no desligamento; atualize até lá.
{% endhint %}

{% hint style="warning" %}
Esta biblioteca funciona **apenas no navegador**. Ela depende de `navigator.mediaDevices`, `AudioContext`, `RTCPeerConnection` e Socket.IO — nenhum destes está disponível no Node.js.
{% endhint %}

## Instalar o pacote

{% tabs %}
{% tab title="pnpm" %}
```bash
pnpm add @wavoip/wavoip-api
```
{% endtab %}

{% tab title="npm" %}
```bash
npm install @wavoip/wavoip-api
```
{% endtab %}

{% tab title="yarn" %}
```bash
yarn add @wavoip/wavoip-api
```
{% endtab %}
{% endtabs %}

## Notas sobre frameworks

A biblioteca é independente de framework. Use-a com React, Vue, Svelte, JS puro ou qualquer outro ambiente de navegador.

{% hint style="info" %}
Se você estiver usando um bundler como Vite ou webpack, os arquivos AudioWorklet são empacotados automaticamente. Nenhuma configuração extra é necessária.
{% endhint %}
