---
description: Compare two ways to group reviewer observations by behavior and error type
---

1. Read the reviewer's notes for the dataset in `$ARGUMENTS` with `ea_list_notes`. Page through the requested sample. Check `ea_list_categories` for existing definitions. Keep agent notes separate.
2. Propose specific actions and omissions in one draft. Group by shared error type and correction in another. Explain the most consequential difference. Offer a single grouping if the evidence supports only one.
3. Cite trace IDs and turns, inclusion and exclusion rules and a near miss where available. Leave unclear cases ungrouped. Invite the reviewer to choose, move notes and edit the boundaries.
4. Keep drafts in the conversation. **Axial Codes → Group notes** offers interactive proposals and approval. The `ea_propose_axial_codes` tool writes a candidate per machine label and cannot group reviewer observations. Run Quail only on a separate request.
