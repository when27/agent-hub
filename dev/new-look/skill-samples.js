// Made-up skills for the tests of the Skills page and its model.

export const skillGroups = () => [
  { id: "my", title: "My skills", description: "", canAdd: true, locked: "" },
  { id: "hub", title: "Agent Hub", description: "", canAdd: false, locked: "" },
  { id: "plugin:this-computer", title: "This computer", description: "", canAdd: false, locked: "It is off." },
];

export const skillFile = (parts = {}) => ({
  key: "my/release-notes/SKILL.md",
  group: "my",
  name: "my-release-notes",
  title: "release-notes",
  topic: "",
  file: "SKILL.md",
  description: "Use before release-notes.",
  bytes: 1500,
  isCore: false,
  canRemove: true,
  ...parts,
});
