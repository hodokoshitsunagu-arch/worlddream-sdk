export function projectLobby(rooms) {
  return [...rooms]
    .filter((room) => room.status === 'active' && room.visibility === 'public')
    .map((room) => ({
      code: room.code,
      name: room.name,
      onlineCount: [...room.members.values()].filter((member) => member.online).length,
      micRoleCount: [...room.members.values()].filter((member) => member.micRole).length,
      hostPresent: [...room.members.values()].some(
        (member) => member.accountId === room.hostAccountId && member.online,
      ),
      game: room.currentGameSessionId ? { active: true } : null,
    }))
    .sort((left, right) => left.name.localeCompare(right.name) || left.code.localeCompare(right.code));
}
