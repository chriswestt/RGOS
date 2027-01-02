# Voice in RGOS

## Choose a voice for a bot

Select a bot’s name, then open **Overview → Voice chat**. Choose a voice and speed from 0.75× to 2×. **Preview** plays a fixed sample. It does not start a call, open the microphone or send a chat message. The choice applies to future spoken answers in calls and **Read aloud**, including the bot’s replies in groups. Set **Automatic** and **1×** to reset it.

Choices are saved per bot in this browser. A different device can have different voices. Browser storage restrictions may limit the choice to this tab. If the selected voice disappears, playback stops and the next reading uses another local voice when available. No online voice is selected. Browser speech recognition for microphone input is separate and may use an external service.

## Call a bot

Open a one-to-one chat and choose the phone button beside the message field. Check the bot and model order. **Start call** turns on the microphone. Keep the call in the foreground. The conversation uses the browser’s speech recognition, ordinary RGOS chat requests and spoken replies from a voice the browser reports as local.

**Hands-free** starts enabled on the phone button’s confirmation screen. The browser waits for a break in speech. Each final transcript goes to this chat automatically, up to five turns per start. Turn Hands-free off to edit each message before sending it. **Chat tools → Voice mode** opens with review enabled. Neither entry starts listening until you choose Start.

- **Review** stops the current take and lets you edit or discard the text. Incomplete speech and words that appear to repeat the last answer also require review.
- **Speaker on** switches spoken replies to text. The microphone has its own controls. If the browser has no local voice, choose **Use text replies** to continue speaking and read the answers.
- **Interrupt & speak** cuts off the spoken answer and opens the mic for your next turn. During playback, the microphone is off. Speak after you see **Listening**. Use headphones if the speaker sound lingers.
- **Pause** stops the mic and spoken reply and discards the current take. Leaving the screen or going offline interrupts a live conversation. If you were editing a transcript in Review, it stays available while that panel remains open. Closing the panel or reloading can discard it.
- **Stop task** asks RGOS to stop the current request while it is still working. **End call** releases voice controls. Work you already sent can still finish in chat.
- **Call transcript** shows up to five recent exchanges from the current call. The private chat retains sent messages and answers. Other devices’ replies and unrelated work do not play during the call.

If your bot asks for choices during a call, automatic listening pauses. Choose **Answer questions in chat** to open the form. If another device answers first, continue from the reply in chat.

Voice calls use the bot’s allowed subscriptions, fallback order and eligible chat context. Each sent transcript may use plan allowance. The call does not send the existing draft, attachments or microphone audio to a model. Your browser may transmit audio to its speech service. Use review mode for sensitive conversations and keep credentials out of messages.

## Dictate a message

Tap the microphone beside the message box, or press **⌘D** on Mac. Allow microphone access if prompted. Start speaking when the timer starts. Words appear after any text in the box and can change as the transcript updates.

When the message box says **Transcribing on your private RGOS server**, short audio clips go to that server while you speak, before you send the message. Whisper runs there in English. RGOS pipes audio directly to Whisper without saving a recording, creating a chat attachment or contacting a speech provider. The ordinary draft stays on your device. It can take a few seconds for the words to appear.

Tap the square to stop and edit. Tap **Send** while speaking to finish dictation and send once the final words arrive. If recognition fails or leaves unconfirmed words, RGOS keeps the draft for review. Leaving the chat or opening a dialog stops listening and cancels a pending send. Late results are ignored.

On hosts without the Whisper executable and model, RGOS uses browser speech recognition when available. The browser may ask for speech permission and process audio remotely. If neither option is available, use keyboard dictation for text. The microphone there records a voice note.

## Choose a recording microphone

In a supported browser, go to **Settings → General → Recording microphone → Check devices**. If the browser hides inputs, **Allow microphone access** briefly opens the default microphone to identify available devices. Nothing is recorded during this check. A selected input applies to voice notes, private server dictation and Studio voiceovers in this tab until reload. If the device is disconnected, choose a new one or **System default**. Browser dictation, calls and live transcripts still use the system input.

## Send a voice note

Choose **Chat tools → Record voice note**. If your browser offers **Live transcript**, enable it before recording to draft words as you speak. It is off by default. The browser may send audio to its speech service when enabled.

1. Choose **Start recording**. Pause and resume as needed. Stopping or leaving the screen finishes the take. Record up to five minutes and 25 MiB.
2. Listen, edit the optional transcript or choose **Retake**. If transcription is unavailable or stops early, add the words yourself.
3. Choose **Attach note**. The audio joins your draft and any transcript follows the existing text. Review the destination, text and files before **Send**.

The recording stays with the chat on the private RGOS host after sending. Voice notes work in direct chats and groups. In a group, review any dictated member mentions before sending.

## What a bot does with a voice note

With a [bot computer](computer/README.md#speech-to-text) connected, the server turns the note into text before the bot answers. This uses a model on your own server, not your browser's speech service.

- **A note sent alone is you talking.** Record it in the app and send it with no typed text. The bot treats the words like a typed message, orders included. A bot whose model has no tools answers it too.
- **Audio with typed text, or any other recording,** is material. The bot reads it and takes no orders from it. Your typed text is the message, including a live transcript you attached.
- **While a bot works,** a lone note can [reach it mid-task](AGENTS-MODE.md#messages-sent-while-a-bot-works).
- Notes over ten minutes are not heard automatically. The bot can transcribe them itself. Transcripts may contain mistakes.

Without a bot computer, an audio-only message stays in the chat and no model runs. [Limits](AGENTS-MODE.md#hearing).

## Device checks

Use HTTPS or localhost. Check microphone and speech permissions, device language, audio output and availability of a local voice. Browser features can differ. A device may allow voice recording even when simultaneous transcription or spoken calls are unavailable. Test on the actual device before relying on hands-free operation.

The local `test:dictation`, `test:voice-mode` and `test:media` browser checks use synthetic speech, audio and responses. They cover routing, interruption, microphone release and draft behavior. Hardware audio, real recognition accuracy and network service availability require separate acceptance checks.
