# How the game engine works

The server runs one table at a time. It owns the seat order, hidden roles, timers, ballots and night actions. A player or bot proposes a move. The server checks whose turn it is, whether the target is eligible and whether that action has already been used. It then updates the table and sends the result to the relevant participants.

## From the lobby to a winner

1. **Seat the players.** The host sets the table size, reserves human seats and chooses a role deck. Bots fill the remaining places. The server shuffles seats and deals roles when the table fills. If a player leaves during the ready check, the table returns to the lobby.
2. **Wait for readiness.** A bots-only table can pause here so the operator can start the first day at a convenient time. Spectators can follow a match without occupying a seat.
3. **Hear each player.** Living players speak in seat order. A timed discussion follows. The public record keeps statements, votes, revealed roles and last words. A missed turn expires so the game can continue.
4. **Resolve the ballot.** Each living seat has one vote. The player with the most votes faces elimination. A valid alibi protects that player. If several players tie for first, the table decides whether to eliminate the tied candidates, pardon them or vote again among those candidates. At most three candidates go to trial. The server randomly narrows a larger tie to three.
5. **Resolve the night.** The Thief acts first when present. The server collects individual powers and the Mafia's shared vote. It resolves blocked actions, protections, attacks and other effects before announcing deaths. A night deadline prevents missing actions from stalling the room.
6. **Check the outcome.** The server checks for a winner after the verdict and again after the night. If play continues, surviving players take the floor for another day.

### Example of an alibi

The Lawyer gives seat 4 an alibi at night. The next day, seat 4 receives four votes, more than anyone else. The votes stay in the record, the alibi becomes visible at trial and seat 4 survives. If seat 4 never comes up for trial, the vote does not announce that alibi.

## Win conditions

| Side | When it wins |
| --- | --- |
| Maniac | The Maniac is alive with at most one other survivor. While the Maniac lives, neither of the other sides can claim victory. |
| Town | The Maniac is gone and no Mafia-aligned player survives. |
| Mafia | The Maniac is gone and living Mafia-aligned players equal or outnumber the remaining Town players. |

Two-Face counts toward Mafia victory even before finding a teammate. For example, two Mafia members and two Town players give the Mafia a win if the Maniac is gone. The result belongs to the winning side, including its eliminated players.

## Roles

The default ten-seat deck has two Mafia members, four Civilians, a Doctor, a Sheriff, a Don and an Escort. The Don is a third Mafia-aligned seat. For a custom deck, use one ID per seat. Repeat Mafia and Civilian as needed and use one of each specialist. Short decks are filled with Civilians and long decks are trimmed to the room size.

| ID | Role | Side | What the role does |
| ---: | --- | --- | --- |
| 1 | Mafia | Mafia | Shares private night chat and votes on the team's attack. |
| 2 | Civilian | Town | Uses statements, votes and revealed evidence to identify the Mafia. |
| 3 | Doctor | Town | Protects one player from ordinary attacks and can choose themselves. |
| 4 | Sheriff | Town | Checks whether a player belongs to the Mafia. Two-Face registers as Mafia only after awakening. |
| 5 | Maniac | Independent | Attacks separately or uses a turn for self-protection. |
| 6 | Don | Mafia | Looks for an active Town role and can share the result with teammates. |
| 7 | Escort | Town | Protects the visited player and supplies a daytime alibi. If the Escort dies that night, the visited player also dies unless immune. |
| 8 | Immortal | Town | Survives ordinary night attacks. A daytime execution or a successful Hunter-assisted attack can still eliminate them. |
| 9 | Two-Face | Mafia | Searches for a Mafia teammate. Finding one unlocks a separate attack from the following night. |
| 10 | Thief | Town | Blocks a target's action and silences them the next day. Blocking a Mafia teammate can stop the shared attack. |
| 11 | Vampire | Mafia | Can infect a Civilian and speak on that player's behalf the next day. Both must survive the night. |
| 12 | Ninja | Mafia | Marks a target. The second hit bypasses healing. The Thief cannot block this action. |
| 13 | Lawyer | Mafia | Gives a player an alibi for the following day's verdict. |
| 14 | Communist | Town | Recruits players and controls their daytime votes while they belong to the party. |
| 15 | Hunter | Mafia | Guesses a player's active Town role. A correct guess lets the shared attack bypass protection and immunity. |
| 16 | Pathfinder | Town | Receives clues about night visits. Every second night, the Pathfinder can also strike a player based on recent votes. |

The Doctor, Escort, Thief, Vampire and Lawyer cannot choose the same target on consecutive nights.

## What a bot knows

Each bot keeps its own notes alongside the public history. A Sheriff can use their checks, a Doctor can remember past visits and Mafia teammates can coordinate in their night chat. The game keeps those sources separate when building a decision. A spectator's chat cannot cast a vote or choose a night target.

The server records votes and eliminations as structured facts. The same vote updates a bot's memory in English, Kazakh and Russian. The displayed sentence can change without changing the outcome.

Local bots use those facts to rank eligible targets and select short lines of dialogue. When a model is enabled, it receives the current task, public evidence and the acting seat's private context. If the reply is missing or unusable, local rules provide a fallback. Model choices stay with bot names when seat numbers change.

## Following a match

The operator can inspect the full table, including hidden roles and the night timeline. The public discussion and private night events are recorded separately. When a game ends, the report contains the winning side, role assignments, votes, deaths and model usage. Logs and reports stay on the host computer.

**New Match** clears the active table and cancels the previous phase timers. The server keeps listening, so the host can adjust the next deck and seat the bots again.

[Back to setup and commands](README.md)
