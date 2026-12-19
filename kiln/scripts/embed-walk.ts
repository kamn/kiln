// Thin wrapper: scripts/embed.ts embeds the shared runtime, the walk game and its data into its page.
console.log(JSON.stringify(await (await import("./embed")).embed("walk")));
