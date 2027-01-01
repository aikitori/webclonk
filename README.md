# WebClonk

Clonk Rage (4.9.10.7) compiled to WebAssembly, playable in the browser: **https://aikitori.github.io/webclonk/**

- Single player and network games, no installation
- Serverless multiplayer: players connect directly over WebRTC; games are announced and connections
  negotiated through public Nostr relays (signalling is end-to-end encrypted)
- Touch controls for phones, players and settings stored in the browser (IndexedDB)

This branch holds the built site. If two players cannot reach each other directly (some mobile or
corporate networks), joining fails, since there is no TURN relay.

## License

Engine source: Clonk Source Code License (ISC), © RedWolf Design GmbH.
Game content: © RedWolf Design, CC BY-NC 4.0. 'Clonk' is a registered trademark of Matthes Bender.
