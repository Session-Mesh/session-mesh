# Unsent phone line during terminal recovery

The Chromium transport test uses a synthetic session at 390 × 800. The first view shows an
editable line before suspension. The second shows it after the adapter binds the same session
again. The test checks that the new channel received no input frames.

| Before suspension | After binding the same terminal |
| --- | --- |
| ![Unsent note in the phone editor](before.png) | ![The same note remains editable](restored.png) |

These captures show the editor with a test adapter. They do not measure network recovery time.
The draft stays in the page. A different session or a new session with the same name cannot
claim it. Closing the page discards the in-memory draft.

If the sign-in expires during suspension, the phone offers a local copy of the
unsent text. Close keeps the draft available in Account. Discard removes it
so the user can sign in again. The synthetic test uses no account data.

![Expired sign-in with local draft recovery](expired.png)
