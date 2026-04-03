# Mic Drop Demo

A browser demo where a wall of text (rendered with [@chenglou/pretext](https://github.com/chenglou/pretext)) reflows in real-time around a mic you fling through it curling-style. When the mic decelerates to a stop, words within a circular radius are collected and sent to the [ElevenLabs Music API](https://elevenlabs.io/docs/api-reference/music/compose-detailed) to generate a freestyle rap track. As the track plays, each collected word gets underlined in sync with the actual lyrics (using word-level timestamps from the API), then disappears from the page. When the track ends, all remaining text explodes outward in a physics-based animation.

https://github.com/PennyroyalTea/mic-drop-demo/raw/main/demo.mp4

## Setup

```bash
npm install
cp .env.example .env  # add your ElevenLabs API key
npm run dev
```
