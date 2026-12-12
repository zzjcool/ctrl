# 018 — One failure, one channel

Rule: §8.13.

The channel is decided by how long the reader must keep the error, not by which file raised it. A toast
is momentary: the result of one act the reader just took and does not have to remember, such as
上传失败 or 已回退. It states an outcome and leaves; it never stands in for state, because the row, the
field and the counter must keep whatever the server still holds. A panel's own `.panel-note.is-fail`
line is standing: a failure bound to one region, hidden in the frame that region succeeds. `#conn-dot`
with `.is-conn-fail` is ambient: one global fact the reader did not cause and cannot fix from the page.

Two renderings of one failure read as two failures, and the one the reader dismisses is not the one
that is still standing. So a write that fails inside a panel is either that panel's line or a toast; a
poll failure that has already set `#conn-dot` is not repeated as a toast; and an error already named in
a panel's line is not also announced.

Every standing error container carries `role="alert"`, so it is announced when the region paints it
instead of waiting behind the reads around it. The toast host keeps its polite `role="status"`: the
same failure is already announced assertively by the channel that owns it, and an assertive toast
would be its second announcement.
