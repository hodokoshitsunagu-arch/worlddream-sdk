export const ROOM_PROTOCOL_VERSION = 1;
export const ROOM_MEMBER_LIMIT = 32;
export const ROOM_MIC_LIMIT = 8;
export const ACTIVE_ROOM_LIMIT = 25;
export const ACTIVE_ROOM_MEMBER_LIMIT = 800;

export const ROOM_LIMITS = Object.freeze({
  members: ROOM_MEMBER_LIMIT,
  microphoneRoles: ROOM_MIC_LIMIT,
});

export const SERVICE_LIMITS = Object.freeze({
  activeRooms: ACTIVE_ROOM_LIMIT,
  activeMembers: ACTIVE_ROOM_MEMBER_LIMIT,
});
