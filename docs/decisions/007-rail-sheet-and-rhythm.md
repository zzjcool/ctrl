# 007 — The phone rail is a bottom sheet

Rules: §1.13, §1.14 and §5.

The rail was a 320px left drawer, which on a 390px phone left 70px of page and put the thumb on the
wrong edge of the screen. The list, the footer and the focus field all want the full width, and the
bottom edge is the one the thumb reaches without moving the hand; a sheet also keeps the page readable
above it, which a full-height drawer did not. The rail's break stays 900 and the panel's stays 919
because the 900 block is the one that also carries the phone's single column and its settings view.

The sheet is the height it says it is whether its view is short or tall, so the menu, a module page,
the preview panel and a memory list of any length share one `min(80dvh, 680px)` geometry: opening a
view never moves the top edge and a short view is left with air below it instead of a smaller sheet.

The rail's vertical rhythm is the same kind of decision. A footer that follows the last row leaves a
hole at the bottom of the column; sections stretched to fill the rail read as three floating islands.
So the scroll area is the one box that grows and the six groups end on the 16px bottom pad, keeping
their 4px rhythm on a 390×844 phone. The menu's two switches moved to the settings page's 系统 block
because a control that changes what the agent may do by itself belongs beside the things it
configures; `自治` is the row under `dev` rather than a chip, because the phone's 30px line already
carries the connection words, the panel control and `workers N/M`.
