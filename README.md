# Resonant

[Open Resonant](https://resonant.lat) · [Project overview](https://manuelalvarez.cc/project-resonant) · [Manuel Alvarez](https://manuelalvarez.cc/)

Describe the music you want, find tracks in a shared library, and turn a playlist into a continuous DJ mix. Your playlists, search results, and listening history stay tied to your account.

## Try a mix

1. Sign in with Google or email. In **PlaylistIQ**, try “Give me 10 deep house tracks that start mellow and build energy.”
2. Select **Find tracks**. Listen to the matches, see why they fit, then choose **Save playlist** or **Create mix**.
3. Open **DJ mixes** to listen while the mix renders. Select a section on either deck to jump to it once it’s ready. Download the finished mix as an M4A within seven days.
4. In Resonant 0.4.3, open **Edit transition** below the decks. Try “Loop the first 4 bars of the incoming track once.” Watch the selected transition while it renders. Use **Compare versions** to hear the [new handoff](docs/TRANSITION_EDITOR.md) and the previous version. Switch recordings from the menu beside the mix title.

## Run the player locally

Run these commands from the repository root with Node.js 22 or newer.

```sh
cd packages/web-player
npm run dev
```

Open the [demo collection](http://127.0.0.1:4173/#demo) and select **Play all**. The six generated tracks need no account or API key. The hosted catalog, analysis data, and cloud services are separate.

## How it works

[PlaylistIQ](packages/prompt-to-playlist/) turns your request into filters and ranks tracks using [audio features](packages/prompt-to-playlist/docs/AUDIO_FEATURES.md). The [mix engine](deploy/serverless/mix/) uses song sections and beat timing to plan transitions. The [web player](packages/web-player/) shows both decks in sync with playback.
