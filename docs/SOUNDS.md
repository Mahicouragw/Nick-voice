# The two tones

Nick Bridge plays two short tones, and they are **generated on the phone at runtime** by
`android.media.ToneGenerator` — the tone generator every Android device ships with.

There is no audio file in this repository, nothing is downloaded, and no third-party
recording is used. That makes the licensing question simple: these are system tones
produced by the platform, not works of authorship shipped by this project, so there is no
CC0/public-domain asset to attribute — and nothing here can become unlicensed later.

| cue | when | why it sounds like that |
|---|---|---|
| `TONE_PROP_BEEP2` (110 ms) | the instant a recognised command is accepted, before any work starts | short, rising, unmistakably "heard you" |
| `TONE_PROP_PROMPT` (130 ms) | after an action **succeeded** | a different pitch, so "done" can never be confused with "heard you" |
| `TONE_SUP_ERROR` (150 ms) | when the action failed, or the run never came back | flat and low: not the completion tone |
| `TONE_PROP_ACK` (110 ms) | the name was heard on its own, with no command after it | the "go on" pip |

Rules the code keeps:

- the completion tone plays only when the server's `summary` event says `ok: true`;
- a failed action gets the error tone, never the completion tone;
- both tones can be switched off independently, and the volume is a 0–100 setting
  (Settings → Voice);
- the tones are **not** spoken words: nothing is said at the start of a request.

If you ever want recorded sounds instead, the requirement is CC0 (public domain) sources
such as freesound.org's CC0 filter or the Mixkit free licence, copied into
`android/app/src/main/res/raw/` **with the licence text kept next to them**. Nothing in
the current build needs that.
