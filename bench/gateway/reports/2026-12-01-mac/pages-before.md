#### ws-files (`/workspaces/ws_bio?view=files`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 14 | GET /me, GET /workspaces/{id}, GET /workspaces, GET /workspaces/{id}/topics, GET /workspaces/{id}/files, GET /workspaces/{id}/materials, GET /workspaces/{id}/conversations, GET /bank/progress, GET /notifications/unread-count, GET /todo, GET /workspaces/{id}/study/members, GET /workspaces/{id}/recent, POST /workspaces/{id}/visit, GET /stream (modelled) |
| Next 60 s, no input | 0 | - |
| Use (54 s) | 19 | GET /files/{id} ×4, POST /files/{id}/open ×3, GET /files/{id}/links ×3, GET /workspaces, GET /files/{id}/annotations, GET /workspaces/{id}/dashboard, GET /todo, GET /learning/continue, GET /workspaces/{id}/assignments, GET /materials/{id}, POST /materials/{id}/open, POST /materials/{id}/collaboration-token |
| Peak 60 s | 19 | GET /files/{id} ×4, POST /files/{id}/open ×3, GET /files/{id}/links ×3, GET /workspaces, GET /files/{id}/annotations, GET /workspaces/{id}/dashboard, GET /todo, GET /learning/continue, GET /workspaces/{id}/assignments, GET /materials/{id}, POST /materials/{id}/open, POST /materials/{id}/collaboration-token |

#### ws-chat (`/workspaces/ws_bio?view=chat`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 13 | GET /me, GET /workspaces/{id}, GET /workspaces, GET /workspaces/{id}/topics, GET /workspaces/{id}/files, GET /workspaces/{id}/materials, GET /workspaces/{id}/conversations, GET /bank/progress, GET /notifications/unread-count, GET /todo, GET /workspaces/{id}/study/members, POST /workspaces/{id}/visit, GET /stream (modelled) |
| Next 60 s, no input | 0 | - |
| Use (60 s) | 10 | GET /workspaces/{id}/materials ×4, GET /conversations/{id}/messages ×2, POST /workspaces/{id}/chat/stream [ai] ×2, GET /workspaces/{id}/conversations ×2 |
| Peak 60 s | 13 | GET /me, GET /workspaces/{id}, GET /workspaces, GET /workspaces/{id}/topics, GET /workspaces/{id}/files, GET /workspaces/{id}/materials, GET /workspaces/{id}/conversations, GET /bank/progress, GET /notifications/unread-count, GET /todo, GET /workspaces/{id}/study/members, POST /workspaces/{id}/visit, GET /stream (modelled) |

#### account-chat (`/chat`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 7 | GET /me, GET /conversations, GET /workspaces, GET /notifications/unread-count, GET /todo, GET /bank/progress, GET /stream (modelled) |
| Next 60 s, no input | 0 | - |
| Use (18 s) | 1 | GET /conversations/{id}/messages |
| Peak 60 s | 7 | GET /me, GET /conversations, GET /workspaces, GET /notifications/unread-count, GET /todo, GET /bank/progress, GET /stream (modelled) |

#### study (`/workspaces/ws_bio/study/practice`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 14 | GET /me, GET /workspaces/{id}, GET /workspaces, GET /workspaces/{id}/topics, GET /workspaces/{id}/files, GET /workspaces/{id}/materials, GET /workspaces/{id}/conversations, GET /bank/progress, GET /workspaces/{id}/practice, GET /notifications/unread-count, GET /todo, GET /workspaces/{id}/study/members, POST /workspaces/{id}/visit, GET /stream (modelled) |
| Next 60 s, no input | 0 | - |
| Use (54 s) | 7 | GET /item-banks/{id}/questions, GET /item-banks/{id}/tags, GET /workspaces/{id}/dashboard, GET /workspaces/{id}/recent, GET /todo, GET /learning/continue, GET /workspaces/{id}/assignments |
| Peak 60 s | 14 | GET /me, GET /workspaces/{id}, GET /workspaces, GET /workspaces/{id}/topics, GET /workspaces/{id}/files, GET /workspaces/{id}/materials, GET /workspaces/{id}/conversations, GET /bank/progress, GET /workspaces/{id}/practice, GET /notifications/unread-count, GET /todo, GET /workspaces/{id}/study/members, POST /workspaces/{id}/visit, GET /stream (modelled) |

#### learning (`/learning`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 8 | GET /me, GET /learning/history, GET /learning/overview, GET /learning/continue, GET /notifications/unread-count, GET /todo, GET /bank/progress, GET /stream (modelled) |
| Next 60 s, no input | 0 | - |
| Use (41 s) | 5 | GET /learning/history ×2, GET /workspaces, GET /item-banks/me/questions, GET /item-banks/me/tags |
| Peak 60 s | 8 | GET /me, GET /learning/history, GET /learning/overview, GET /learning/continue, GET /notifications/unread-count, GET /todo, GET /bank/progress, GET /stream (modelled) |

#### todo (`/todo`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 5 | GET /me, GET /todo, GET /notifications/unread-count, GET /bank/progress, GET /stream (modelled) |
| Next 60 s, no input | 0 | - |
| Use (45 s) | 3 | GET /todo/done, GET /todo, GET /me |
| Peak 60 s | 5 | GET /me, GET /todo, GET /notifications/unread-count, GET /bank/progress, GET /stream (modelled) |

#### assign-staff (`/workspaces/ws_bio/assignments?assignment=as_osmosis`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 18 | POST /materials/{id}/collaboration-token ×2, GET /me, GET /workspaces/{id}, GET /workspaces, GET /workspaces/{id}/topics, GET /workspaces/{id}/files, GET /workspaces/{id}/materials, GET /workspaces/{id}/conversations, GET /assignments/{id}, GET /bank/progress, GET /notifications/unread-count, GET /todo, GET /workspaces/{id}/study/members, POST /workspaces/{id}/visit, GET /materials/{id}, GET /assignments/{id}/report, GET /stream (modelled) |
| Next 60 s, no input | 0 | - |
| Use (54 s) | 19 | GET /assignment-attempts/{id} ×6, POST /materials/{id}/collaboration-token ×4, GET /editor-assets/{id}/resolve ×3, GET /materials/{id} ×2, GET /workspaces/{id}/members, GET /workspaces/{id}/assignments, GET /assignments/{id}, GET /assignments/{id}/report |
| Peak 60 s | 19 | GET /assignment-attempts/{id} ×6, POST /materials/{id}/collaboration-token ×4, GET /editor-assets/{id}/resolve ×3, GET /materials/{id} ×2, GET /workspaces/{id}/members, GET /workspaces/{id}/assignments, GET /assignments/{id}, GET /assignments/{id}/report |

#### assign-learner (`/workspaces/ws_phys/assignments`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 13 | GET /me, GET /workspaces/{id}, GET /workspaces, GET /workspaces/{id}/topics, GET /workspaces/{id}/files, GET /workspaces/{id}/materials, GET /workspaces/{id}/conversations, GET /workspaces/{id}/assignments, GET /bank/progress, GET /notifications/unread-count, GET /todo, POST /workspaces/{id}/visit, GET /stream (modelled) |
| Next 60 s, no input | 0 | - |
| Use (86 s) | 19 | GET /todo ×3, GET /assignments/{id} ×2, GET /workspaces/{id}/materials ×2, GET /assignment-attempts/{id} ×2, GET /stream (modelled) ×2, POST /assignments/{id}/start, GET /{id}, GET /workspaces, POST /workspaces/{id}/visit, GET /workspaces/{id}/topics, GET /workspaces/{id}/files, GET /workspaces/{id}/conversations, GET /notifications/unread-count |
| Peak 60 s | 13 | GET /me, GET /workspaces/{id}, GET /workspaces, GET /workspaces/{id}/topics, GET /workspaces/{id}/files, GET /workspaces/{id}/materials, GET /workspaces/{id}/conversations, GET /workspaces/{id}/assignments, GET /bank/progress, GET /notifications/unread-count, GET /todo, POST /workspaces/{id}/visit, GET /stream (modelled) |

#### approve (`/workspaces/ws_bio/assignments?assignment=as_paper`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 21 | GET /editor-assets/{id}/resolve ×3, POST /materials/{id}/collaboration-token ×2, GET /me, GET /workspaces/{id}, GET /workspaces, GET /workspaces/{id}/topics, GET /workspaces/{id}/files, GET /workspaces/{id}/materials, GET /workspaces/{id}/conversations, GET /assignments/{id}, GET /bank/progress, GET /notifications/unread-count, GET /todo, GET /workspaces/{id}/study/members, POST /workspaces/{id}/visit, GET /materials/{id}, GET /assignments/{id}/report, GET /stream (modelled) |
| Use (13 s) | 11 | GET /assignment-attempts/{id} ×4, GET /assignments/{id}/report ×2, POST /assignment-attempts/{id}/marks, GET /workspaces/{id}/study/members, GET /workspaces/{id}/materials, GET /todo, GET /assignments/{id} |
| Peak 60 s | 32 | GET /assignment-attempts/{id} ×4, GET /assignments/{id}/report ×3, GET /editor-assets/{id}/resolve ×3, GET /workspaces/{id}/materials ×2, GET /assignments/{id} ×2, GET /todo ×2, GET /workspaces/{id}/study/members ×2, POST /materials/{id}/collaboration-token ×2, GET /me, GET /workspaces/{id}, GET /workspaces, GET /workspaces/{id}/topics, GET /workspaces/{id}/files, GET /workspaces/{id}/conversations, GET /bank/progress, GET /notifications/unread-count, POST /workspaces/{id}/visit, GET /materials/{id}, POST /assignment-attempts/{id}/marks, GET /stream (modelled) |

#### bank (`/qb`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 6 | GET /me, GET /notifications/unread-count, GET /todo, GET /bank/syllabus, GET /bank/progress, GET /stream (modelled) |
| Next 60 s, no input | 0 | - |
| Use (77 s) | 10 | GET /bank/questions ×4, GET /bank/topics/quadratic-equations/summary, GET /bank/topics/quadratic-equations/marks, GET /bank/topics/quadratic-equations/questions, GET /bank/topics/probability/summary, GET /bank/topics/probability/marks, GET /bank/topics/probability/questions |
| Peak 60 s | 9 | GET /bank/questions ×3, GET /bank/topics/quadratic-equations/summary, GET /bank/topics/quadratic-equations/marks, GET /bank/topics/quadratic-equations/questions, GET /bank/topics/probability/summary, GET /bank/topics/probability/marks, GET /bank/topics/probability/questions |

#### bank-practice (`/qb/practice/bank-practice-5`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 10 | GET /me, GET /notifications/unread-count, GET /todo, GET /bank/syllabus, GET /bank/topics/practice/marks, GET /bank/progress, GET /bank/topics/practice/questions, GET /bank/topics/practice/summary, GET /bank/questions, GET /stream (modelled) |
| Next 60 s, no input | 0 | - |
| Use (61 s) | 49 | GET /bank/topics/practice/marks ×12, GET /bank/progress ×12, GET /bank/topics/practice/summary ×12, POST /bank/questions/bank-practice-1/check [ai], POST /bank/questions/bank-practice-3/check [ai], POST /bank/questions/bank-practice-5/check [ai], POST /bank/questions/bank-practice-7/check [ai], POST /bank/questions/bank-practice-9/check [ai], POST /bank/questions/bank-practice-11/check [ai], POST /bank/questions/bank-practice-13/check [ai], POST /bank/questions/bank-practice-15/check [ai], GET /bank/questions, POST /bank/questions/bank-practice-17/check [ai], POST /bank/questions/bank-practice-19/check [ai], POST /bank/questions/bank-practice-21/check [ai], POST /bank/questions/bank-practice-23/check [ai] |
| Peak 60 s | 49 | GET /bank/topics/practice/marks ×12, GET /bank/progress ×12, GET /bank/topics/practice/summary ×12, POST /bank/questions/bank-practice-1/check [ai], POST /bank/questions/bank-practice-3/check [ai], POST /bank/questions/bank-practice-5/check [ai], POST /bank/questions/bank-practice-7/check [ai], POST /bank/questions/bank-practice-9/check [ai], POST /bank/questions/bank-practice-11/check [ai], POST /bank/questions/bank-practice-13/check [ai], POST /bank/questions/bank-practice-15/check [ai], GET /bank/questions, POST /bank/questions/bank-practice-17/check [ai], POST /bank/questions/bank-practice-19/check [ai], POST /bank/questions/bank-practice-21/check [ai], POST /bank/questions/bank-practice-23/check [ai] |

#### note (`/workspaces/ws_bio?material=mat_note_bio_transport`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 17 | GET /me, GET /workspaces/{id}, GET /workspaces, GET /workspaces/{id}/topics, GET /workspaces/{id}/files, GET /workspaces/{id}/materials, GET /workspaces/{id}/conversations, GET /bank/progress, GET /notifications/unread-count, GET /todo, GET /workspaces/{id}/study/members, POST /materials/{id}/open, POST /workspaces/{id}/visit, GET /materials/{id}, POST /materials/{id}/collaboration-token, GET /materials/{id}/discussions, GET /stream (modelled) |
| Next 60 s, no input | 0 | - |
| Use (55 s) | 12 | GET /materials/{id} ×4, POST /materials/{id}/collaboration-token ×2, POST /materials/{id}/open ×2, GET /materials/{id}/discussions ×2, GET /quizzes/{id} ×2 |
| Peak 60 s | 17 | GET /me, GET /workspaces/{id}, GET /workspaces, GET /workspaces/{id}/topics, GET /workspaces/{id}/files, GET /workspaces/{id}/materials, GET /workspaces/{id}/conversations, GET /bank/progress, GET /notifications/unread-count, GET /todo, GET /workspaces/{id}/study/members, POST /materials/{id}/open, POST /workspaces/{id}/visit, GET /materials/{id}, POST /materials/{id}/collaboration-token, GET /materials/{id}/discussions, GET /stream (modelled) |

#### note-ai (`/settings?tab=llm`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 6 | GET /me, GET /models, GET /notifications/unread-count, GET /todo, GET /bank/progress, GET /stream (modelled) |
| Use (82 s) | 68 | POST /workspaces/{id}/ai/copilot [editor] ×35, POST /materials/{id}/collaboration-token ×7, GET /materials/{id} ×3, GET /quizzes/{id} ×2, PATCH /me/models, GET /me, GET /models, GET /workspaces, GET /tags, GET /workspaces/{id}, GET /workspaces/{id}/topics, GET /workspaces/{id}/files, GET /workspaces/{id}/materials, GET /workspaces/{id}/conversations, GET /workspaces/{id}/dashboard, GET /workspaces/{id}/recent, GET /learning/continue, GET /workspaces/{id}/assignments, GET /notifications/unread-count, GET /todo, GET /workspaces/{id}/study/members, POST /workspaces/{id}/visit, POST /materials/{id}/open, GET /materials/{id}/discussions, GET /stream (modelled) |
| Peak 60 s | 61 | POST /workspaces/{id}/ai/copilot [editor] ×22, POST /materials/{id}/collaboration-token ×7, GET /materials/{id} ×3, GET /me ×2, GET /models ×2, GET /notifications/unread-count ×2, GET /todo ×2, GET /quizzes/{id} ×2, GET /stream (modelled) ×2, GET /bank/progress, PATCH /me/models, GET /workspaces, GET /tags, GET /workspaces/{id}, GET /workspaces/{id}/topics, GET /workspaces/{id}/files, GET /workspaces/{id}/materials, GET /workspaces/{id}/conversations, GET /workspaces/{id}/dashboard, GET /workspaces/{id}/recent, GET /learning/continue, GET /workspaces/{id}/assignments, GET /workspaces/{id}/study/members, POST /workspaces/{id}/visit, POST /materials/{id}/open, GET /materials/{id}/discussions |

#### canvas (`/canvas`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 12 | GET /canvases ×2, GET /me, GET /notifications/unread-count, GET /todo, GET /bank/progress, POST /canvases, GET /materials, GET /workspaces, GET /canvases/{id}, POST /materials/{id}/collaboration-token, GET /stream (modelled) |
| Next 60 s, no input | 0 | - |
| Use (45 s) | 0 | - |
| Peak 60 s | 12 | GET /canvases ×2, GET /me, GET /notifications/unread-count, GET /todo, GET /bank/progress, POST /canvases, GET /materials, GET /workspaces, GET /canvases/{id}, POST /materials/{id}/collaboration-token, GET /stream (modelled) |

#### pdf (`/workspaces/ws_bio?file=f_1`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 17 | GET /me, GET /workspaces/{id}, GET /workspaces, GET /workspaces/{id}/topics, GET /workspaces/{id}/files, GET /workspaces/{id}/materials, GET /workspaces/{id}/conversations, GET /files/{id}, GET /bank/progress, GET /notifications/unread-count, GET /todo, GET /workspaces/{id}/study/members, GET /files/{id}/links, GET /files/{id}/annotations, POST /files/{id}/open, POST /workspaces/{id}/visit, GET /stream (modelled) |
| Next 60 s, no input | 0 | - |
| Use (48 s) | 5 | GET /workspaces, GET /files/{id}, POST /files/{id}/open, GET /files/{id}/links, GET /files/{id}/annotations |
| Peak 60 s | 17 | GET /me, GET /workspaces/{id}, GET /workspaces, GET /workspaces/{id}/topics, GET /workspaces/{id}/files, GET /workspaces/{id}/materials, GET /workspaces/{id}/conversations, GET /files/{id}, GET /bank/progress, GET /notifications/unread-count, GET /todo, GET /workspaces/{id}/study/members, GET /files/{id}/links, GET /files/{id}/annotations, POST /files/{id}/open, POST /workspaces/{id}/visit, GET /stream (modelled) |

#### office (`/workspaces/ws_bio?file=bio-office-docx`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 16 | GET /me, GET /workspaces/{id}, GET /workspaces, GET /workspaces/{id}/topics, GET /workspaces/{id}/files, GET /workspaces/{id}/materials, GET /workspaces/{id}/conversations, GET /files/{id}, GET /bank/progress, GET /notifications/unread-count, GET /todo, GET /workspaces/{id}/study/members, POST /files/{id}/open, POST /workspaces/{id}/visit, GET /files/{id}/links, GET /stream (modelled) |
| Next 60 s, no input | 0 | - |
| Use (44 s) | 4 | GET /workspaces, GET /files/{id}, POST /files/{id}/open, GET /files/{id}/links |
| Peak 60 s | 16 | GET /me, GET /workspaces/{id}, GET /workspaces, GET /workspaces/{id}/topics, GET /workspaces/{id}/files, GET /workspaces/{id}/materials, GET /workspaces/{id}/conversations, GET /files/{id}, GET /bank/progress, GET /notifications/unread-count, GET /todo, GET /workspaces/{id}/study/members, POST /files/{id}/open, POST /workspaces/{id}/visit, GET /files/{id}/links, GET /stream (modelled) |

#### files (`/files`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 7 | GET /me, GET /items, GET /notifications/unread-count, GET /todo, GET /workspaces, GET /bank/progress, GET /stream (modelled) |
| Next 60 s, no input | 0 | - |
| Use (54 s) | 15 | GET /items ×13, GET /drawings, GET /drawings/{id} |
| Peak 60 s | 15 | GET /items ×13, GET /drawings, GET /drawings/{id} |

#### trash (`/files?tab=trash`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 8 | GET /trash ×2, GET /me, GET /notifications/unread-count, GET /todo, GET /workspaces, GET /bank/progress, GET /stream (modelled) |
| Next 60 s, no input | 0 | - |
| Use (37 s) | 6 | GET /trash ×4, POST /trash/{id}/{id}/restore, GET /items |
| Peak 60 s | 8 | GET /trash ×2, GET /me, GET /notifications/unread-count, GET /todo, GET /workspaces, GET /bank/progress, GET /stream (modelled) |

#### settings (`/settings`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 5 | GET /me, GET /notifications/unread-count, GET /todo, GET /bank/progress, GET /stream (modelled) |
| Next 60 s, no input | 0 | - |
| Use (46 s) | 4 | GET /notification-prefs, GET /models, GET /billing, GET /usage |
| Peak 60 s | 5 | GET /me, GET /notifications/unread-count, GET /todo, GET /bank/progress, GET /stream (modelled) |

#### hopper (`/`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 7 | GET /me, GET /workspaces, GET /notifications/unread-count, GET /todo, GET /tags, GET /bank/progress, GET /stream (modelled) |
| Use (60 s) | 52 | GET /todo ×5, GET /stream (modelled) ×5, GET /learning/continue ×4, GET /workspaces/{id} ×3, GET /workspaces/{id}/topics ×3, GET /workspaces/{id}/files ×3, GET /workspaces/{id}/materials ×3, GET /workspaces/{id}/conversations ×3, GET /workspaces/{id}/dashboard ×3, GET /workspaces/{id}/recent ×3, GET /workspaces/{id}/assignments ×3, POST /workspaces/{id}/visit ×3, GET /workspaces/{id}/study/members ×2, GET /workspaces ×2, GET /notifications/unread-count ×2, GET /learning/history, GET /learning/overview, GET /items, GET /conversations, GET /quizzes/{id} |
| Peak 60 s | 54 | GET /todo ×6, GET /stream (modelled) ×5, GET /learning/continue ×4, GET /notifications/unread-count ×3, GET /workspaces/{id} ×3, GET /workspaces/{id}/topics ×3, GET /workspaces/{id}/files ×3, GET /workspaces/{id}/materials ×3, GET /workspaces/{id}/conversations ×3, GET /workspaces/{id}/dashboard ×3, GET /workspaces/{id}/recent ×3, GET /workspaces/{id}/assignments ×3, POST /workspaces/{id}/visit ×2, GET /workspaces ×2, GET /tags, GET /bank/progress, GET /workspaces/{id}/study/members, GET /learning/history, GET /learning/overview, GET /items, GET /conversations, GET /quizzes/{id} |

#### warm-reload (`/workspaces/ws_bio`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 16 | GET /me, GET /workspaces/{id}, GET /workspaces, GET /workspaces/{id}/topics, GET /workspaces/{id}/files, GET /workspaces/{id}/materials, GET /workspaces/{id}/conversations, GET /workspaces/{id}/dashboard, GET /workspaces/{id}/recent, GET /todo, GET /learning/continue, GET /bank/progress, GET /notifications/unread-count, GET /workspaces/{id}/study/members, GET /workspaces/{id}/assignments, POST /workspaces/{id}/visit |
| Use (45 s) | 49 | GET /me ×3, GET /workspaces/{id} ×3, GET /workspaces ×3, GET /workspaces/{id}/topics ×3, GET /workspaces/{id}/files ×3, GET /workspaces/{id}/materials ×3, GET /workspaces/{id}/conversations ×3, GET /workspaces/{id}/dashboard ×3, GET /workspaces/{id}/recent ×3, GET /todo ×3, GET /learning/continue ×3, GET /bank/progress ×3, GET /notifications/unread-count ×3, GET /workspaces/{id}/study/members ×3, GET /workspaces/{id}/assignments ×3, POST /workspaces/{id}/visit ×3, GET /stream (modelled) |
| Peak 60 s | 65 | GET /me ×4, GET /workspaces/{id} ×4, GET /workspaces ×4, GET /workspaces/{id}/topics ×4, GET /workspaces/{id}/files ×4, GET /workspaces/{id}/materials ×4, GET /workspaces/{id}/conversations ×4, GET /workspaces/{id}/dashboard ×4, GET /workspaces/{id}/recent ×4, GET /todo ×4, GET /learning/continue ×4, GET /bank/progress ×4, GET /notifications/unread-count ×4, GET /workspaces/{id}/study/members ×4, GET /workspaces/{id}/assignments ×4, POST /workspaces/{id}/visit ×4, GET /stream (modelled) |

#### bulk-trash-restore (`/files?tab=trash`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 8 | GET /trash ×2, GET /me, GET /notifications/unread-count, GET /todo, GET /workspaces, GET /bank/progress, GET /stream (modelled) |
| Use (122 s) | 274 | GET /trash ×175, POST /trash/{id}/{id}/restore ×89, POST /trash/material/{id}/restore ×10 |
| Peak 60 s | 176 | GET /trash ×123, POST /trash/{id}/{id}/restore ×44, POST /trash/material/{id}/restore ×9 |

#### bulk-files-delete (`/files`)

| Phase | Requests | Endpoints |
| --- | --- | --- |
| Load to idle | 7 | GET /me, GET /items, GET /notifications/unread-count, GET /todo, GET /workspaces, GET /bank/progress, GET /stream (modelled) |
| Use (288 s) | 1087 | GET /items ×844, DELETE /materials/{id} ×145, DELETE /files/{id} ×76, DELETE /editor-assets/{id} ×2, DELETE /files/bio-state-too-large, DELETE /files/bio-state-ready, DELETE /files/bio-state-pending, DELETE /files/bio-state-failed, DELETE /files/bio-text-yaml, DELETE /files/bio-text-tsv, DELETE /files/bio-text-tex, DELETE /files/bio-text-py, DELETE /files/bio-text-json, DELETE /files/bio-text-csv-zh, DELETE /files/bio-text-csv-enzyme, DELETE /files/bio-text-csv-edge, DELETE /files/bio-text-csv, DELETE /files/bio-md-rich, DELETE /files/bio-md-mdx, DELETE /files/bio-md-long, DELETE /files/bio-md-images, DELETE /files/bio-md-html, DELETE /files/bio-md-embeds, DELETE /files/bio-md-broken |
| Peak 60 s | 361 | GET /items ×307, DELETE /files/{id} ×25, DELETE /materials/{id} ×11, DELETE /files/bio-state-pending, DELETE /files/bio-state-failed, DELETE /files/bio-text-yaml, DELETE /files/bio-text-tsv, DELETE /files/bio-text-tex, DELETE /files/bio-text-py, DELETE /files/bio-text-json, DELETE /files/bio-text-csv-zh, DELETE /files/bio-text-csv-enzyme, DELETE /files/bio-text-csv-edge, DELETE /files/bio-text-csv, DELETE /files/bio-md-rich, DELETE /files/bio-md-mdx, DELETE /files/bio-md-long, DELETE /files/bio-md-images, DELETE /files/bio-md-html, DELETE /files/bio-md-embeds, DELETE /files/bio-md-broken |

