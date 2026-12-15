// RTDB security-rules tests for E-Hatud (Customer / Rider / Admin).
// Run with:  npm test   (starts the Auth + Database emulators and executes this file)
// Every write below mirrors a real write path in customer.html, rider.html or admin.html.
import { readFileSync } from "node:fs";
import { initializeTestEnvironment, assertSucceeds, assertFails } from "@firebase/rules-unit-testing";
import { ref, get, set, update, remove, push, runTransaction, query, orderByChild, equalTo, limitToLast } from "firebase/database";

const ADMIN_UID = "HwP4ubLT8Qh4JRJWxgJVwibWNso2";
const env = await initializeTestEnvironment({
  projectId: "e-hatud-8e84a",
  database: {
    host: "127.0.0.1",
    port: 9000,
    rules: readFileSync(new URL("../database.rules.json", import.meta.url), "utf8")
  }
});

await env.clearDatabase(); // start clean so create-once checks are repeatable on a long-running emulator

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log("  ok   " + name); }
  catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e && e.message || e)); }
}

const customer = env.authenticatedContext("anon-customer").database();
const rider = env.authenticatedContext("anon-rider").database();
const other = env.authenticatedContext("anon-other").database();
const admin = env.authenticatedContext(ADMIN_UID, { email: "admin@e-hatud.app" }).database();
const guest = env.unauthenticatedContext().database();

const BID = "BK-1797000000000-123";
const PAX = "PAX-9171234567";
const RDR = "RDR-1797000000000";
const booking = {
  id: BID, refNo: "BK-000000", serviceType: "ride", passengerAccountId: PAX, passengerName: "Test",
  passengerPhone: "09171234567", pickupCoords: { lat: 8.56, lng: 124.47 }, dropoffCoords: { lat: 8.58, lng: 124.46 },
  distanceKm: 2.5, estimateFare: 125, fare: 125, meterStartedAtMs: null, meterAccumulatedMs: 0,
  meterPaused: false, meterDistanceKm: 0, meterTimeCharge: 0, meterFare: 100, status: "pending",
  riderId: null, createdAtMs: 1797000000000, updatedAtMs: 1797000000000
};

console.log("Booking lifecycle");
await check("customer creates booking (set full record)", () => assertSucceeds(set(ref(customer, `e_hatud/bookings/${BID}`), booking)));
await check("guest cannot read bookings", () => assertFails(get(ref(guest, "e_hatud/bookings"))));
await check("rider listens to pending bookings (indexed query)", () => assertSucceeds(get(query(ref(rider, "e_hatud/bookings"), orderByChild("status"), equalTo("pending")))));
await check("customer listens to own bookings (indexed query)", () => assertSucceeds(get(query(ref(customer, "e_hatud/bookings"), orderByChild("passengerAccountId"), equalTo(PAX), limitToLast(30)))));
await check("rider takes rider_active lock (transaction)", () => assertSucceeds(runTransaction(ref(rider, `e_hatud/rider_active/${RDR}`), (c) => (c ? undefined : BID))));
await check("rider accepts booking (transaction pending -> accepted)", async () => {
  const tx = await assertSucceeds(runTransaction(ref(rider, `e_hatud/bookings/${BID}`), (d) => {
    if (!d) return d;
    if (d.status !== "pending") return undefined;
    return { ...d, status: "accepted", riderId: RDR, riderName: "R", rateSnapshot: { baseFare: 100, ratePerKm: 10, timeRatePerMin: 1 } };
  }));
  if (!tx.committed || tx.snapshot.val().riderId !== RDR) throw new Error("accept transaction did not commit");
});
await check("customer pushes live pickup GPS (partial update)", () => assertSucceeds(update(ref(customer, `e_hatud/bookings/${BID}`), { pickupCoords: { lat: 8.561, lng: 124.471 }, updatedAtMs: 1 })));
await check("rider marks Arrived at Customer", () => assertSucceeds(update(ref(rider, `e_hatud/bookings/${BID}`), { arrivedAtMs: 1797000050000, riderStage: "arrived" })));

console.log("In-app chat");
const CHAT = `e_hatud/chats/${BID}`;
const msg = (role, text) => ({ senderRole: role, senderId: role === "rider" ? RDR : PAX, text, timestamp: 1797000055000 });
await check("rider sends a message on an accepted trip (push)", () => assertSucceeds(push(ref(rider, `${CHAT}/messages`), msg("rider", "Nandito na ako sa gate."))));
await check("customer replies (push)", () => assertSucceeds(push(ref(customer, `${CHAT}/messages`), msg("customer", "Ok, palabas na."))));
await check("customer listens to the chat (limitToLast)", () => assertSucceeds(get(query(ref(customer, `${CHAT}/messages`), limitToLast(200)))));
await check("customer marks chat read (lastReadAt/customer)", () => assertSucceeds(set(ref(customer, `${CHAT}/lastReadAt/customer`), 1797000055000)));
await check("guest cannot read chat", () => assertFails(get(ref(guest, `${CHAT}/messages`))));
await check("message with unknown role rejected", () => assertFails(set(ref(rider, `${CHAT}/messages/m-bad-role`), msg("admin", "x"))));
await check("empty message rejected", () => assertFails(set(ref(rider, `${CHAT}/messages/m-empty`), msg("rider", ""))));
await check("message over 500 chars rejected", () => assertFails(set(ref(rider, `${CHAT}/messages/m-long`), msg("rider", "x".repeat(501)))));
await check("extra fields on a message rejected", () => assertFails(set(ref(rider, `${CHAT}/messages/m-extra`), { ...msg("rider", "hi"), html: "<b>x</b>" })));
await check("messages cannot be edited or deleted by clients", async () => {
  await assertSucceeds(set(ref(rider, `${CHAT}/messages/m-fixed`), msg("rider", "original")));
  await assertFails(set(ref(other, `${CHAT}/messages/m-fixed`), msg("rider", "edited")));
  await assertFails(remove(ref(other, `${CHAT}/messages/m-fixed`)));
});
await check("lastReadAt only for customer/rider and numeric", async () => {
  await assertFails(set(ref(rider, `${CHAT}/lastReadAt/admin`), 1));
  await assertFails(set(ref(rider, `${CHAT}/lastReadAt/rider`), "soon"));
});
await check("no chat on a booking that is not accepted", () => assertFails(push(ref(customer, "e_hatud/chats/BK-NOPE/messages"), msg("customer", "hello?"))));
await check("admin can clear a chat", () => assertSucceeds(remove(ref(admin, "e_hatud/chats/BK-NOPE"))));

console.log("In-app voice call signaling");
const CALL = `e_hatud/calls/${BID}`;
const callNode = (o = {}) => ({ callId: "c1", callerRole: "rider", callerId: RDR, status: "ringing", createdAt: 1797000056000, offer: { type: "offer", sdp: "v=0 o=- 1 2 IN IP4 127.0.0.1" }, ...o });
await check("rider rings the customer (offer)", () => assertSucceeds(runTransaction(ref(rider, CALL), () => callNode())));
await check("caller pushes ICE candidates", () => assertSucceeds(push(ref(rider, `${CALL}/callerCandidates`), { candidate: "candidate:1 1 udp 2122260223 10.0.0.2 5000 typ host", sdpMid: "0", sdpMLineIndex: 0 })));
await check("customer reads the call node", () => assertSucceeds(get(ref(customer, CALL))));
await check("guest cannot read the call node", () => assertFails(get(ref(guest, CALL))));
await check("customer answers (answer + connected)", () => assertSucceeds(update(ref(customer, CALL), { answer: { type: "answer", sdp: "v=0 answer" }, status: "connected", connectedAt: 1797000058000 })));
await check("callee pushes ICE candidates", () => assertSucceeds(push(ref(customer, `${CALL}/calleeCandidates`), { candidate: "candidate:2 1 udp 1 10.0.0.3 5001 typ host", sdpMid: "0", sdpMLineIndex: 0 })));
await check("unknown call status rejected", () => assertFails(update(ref(customer, CALL), { status: "video" })));
await check("extra fields on a call rejected (no video)", () => assertFails(update(ref(customer, CALL), { video: true })));
await check("oversized sdp rejected", () => assertFails(update(ref(customer, CALL), { answer: { type: "answer", sdp: "x".repeat(20001) } })));
await check("call without required fields rejected", () => assertFails(set(ref(rider, CALL), { status: "ringing" })));
await check("hang up: status ended", () => assertSucceeds(update(ref(rider, CALL), { status: "ended", endReason: "hangup", endedBy: "rider", endedAt: 1797000070000 })));
await check("signaling node removed after hang-up", () => assertSucceeds(remove(ref(customer, CALL))));
await check("no call on a booking that is not accepted", () => assertFails(set(ref(customer, "e_hatud/calls/BK-NOPE"), callNode({ callerRole: "customer" }))));
await check("stale call node can always be removed", () => assertSucceeds(remove(ref(customer, "e_hatud/calls/BK-NOPE"))));
await check("clients cannot list all calls", () => assertFails(get(ref(customer, "e_hatud/calls"))));

await check("rider starts meter", () => assertSucceeds(update(ref(rider, `e_hatud/bookings/${BID}`), { meterStartedAtMs: 1797000060000, meterSegmentStartedAtMs: 1797000060000, meterAccumulatedMs: 0, meterPaused: false })));
await check("rider pushes GPS + meter (every 4s)", () => assertSucceeds(update(ref(rider, `e_hatud/bookings/${BID}`), { riderCoords: { lat: 8.57, lng: 124.47 }, meterDistanceKm: 0.42, meterTimeCharge: 1, meterFare: 105 })));
await check("rider pauses meter", () => assertSucceeds(update(ref(rider, `e_hatud/bookings/${BID}`), { meterPaused: true, meterPauseReason: "emergency", meterAccumulatedMs: 90000, meterSegmentStartedAtMs: null })));
await check("rider resumes meter", () => assertSucceeds(update(ref(rider, `e_hatud/bookings/${BID}`), { meterPaused: false, meterPauseReason: null, meterSegmentStartedAtMs: 1797000200000 })));
await check("rider completes trip", () => assertSucceeds(update(ref(rider, `e_hatud/bookings/${BID}`), { status: "completed", fare: 112, meterFare: 112, completedAtMs: 1797000600000 })));
await check("rider releases rider_active lock", () => assertSucceeds(set(ref(rider, `e_hatud/rider_active/${RDR}`), null)));

console.log("Stub / malformed booking protection (new .validate rule)");
await check("update on non-existent booking is rejected (no stub record)", () => assertFails(update(ref(rider, "e_hatud/bookings/BK-missing"), { status: "cancelled" })));
await check("write to bookings/null is rejected", () => assertFails(update(ref(customer, "e_hatud/bookings/null"), { status: "cancelled" })));
await check("id must equal key", () => assertFails(set(ref(customer, "e_hatud/bookings/BK-x"), { ...booking, id: "BK-y" })));
await check("unknown status rejected", () => assertFails(update(ref(customer, `e_hatud/bookings/${BID}`), { status: "weird" })));

console.log("Cancellations");
const BID2 = "BK-1797000000001-456";
await check("customer creates second booking", () => assertSucceeds(set(ref(customer, `e_hatud/bookings/${BID2}`), { ...booking, id: BID2 })));
await check("customer cancels pending (transaction)", () => assertSucceeds(runTransaction(ref(customer, `e_hatud/bookings/${BID2}`), (d) => (d ? { ...d, status: "cancelled", updatedAtMs: 2 } : d))));
const BID3 = "BK-1797000000002-789";
await check("admin cancels accepted booking (transaction)", async () => {
  await set(ref(customer, `e_hatud/bookings/${BID3}`), { ...booking, id: BID3, status: "accepted", riderId: RDR });
  await assertSucceeds(runTransaction(ref(admin, `e_hatud/bookings/${BID3}`), (d) => (d ? { ...d, status: "cancelled", cancelledBy: "admin" } : d)));
});

console.log("Presence");
await check("rider writes private presence", () => assertSucceeds(set(ref(rider, `e_hatud/riders/${RDR}`), { id: RDR, isOnline: true, coords: { lat: 8.5, lng: 124.5 }, lastSeenMs: 1 })));
await check("rider writes public presence", () => assertSucceeds(set(ref(rider, `e_hatud/online_riders/${RDR}`), { id: RDR, isOnline: true, lastSeenMs: 1 })));
await check("customer reads online riders (indexed query)", () => assertSucceeds(get(query(ref(customer, "e_hatud/online_riders"), orderByChild("isOnline"), equalTo(true)))));
await check("customer cannot read private rider presence", () => assertFails(get(ref(customer, "e_hatud/riders"))));
await check("admin reads private rider presence", () => assertSucceeds(get(ref(admin, "e_hatud/riders"))));

console.log("Accounts");
const pax = { id: PAX, role: "passenger", status: "active", suspended: false, name: "P", phone: "09171234567" };
await check("customer registers (transaction create)", () => assertSucceeds(runTransaction(ref(customer, `e_hatud/customer_accounts/${PAX}`), (c) => (c ? undefined : pax))));
await check("second Passenger account on the same number is refused (id comes from the number, create-only)", () => assertFails(set(ref(other, `e_hatud/customer_accounts/${PAX}`), { ...pax, name: "Someone Else" })));
await check("customer reads own account", () => assertSucceeds(get(ref(customer, `e_hatud/customer_accounts/${PAX}`))));
await check("customer cannot list all customer accounts", () => assertFails(get(ref(customer, "e_hatud/customer_accounts"))));
await check("customer updates photo field", () => assertSucceeds(update(ref(customer, `e_hatud/customer_accounts/${PAX}`), { photo: "data:", photoUrl: "data:" })));
await check("customer scrubs legacy password fields (null writes)", () => assertSucceeds(update(ref(customer, `e_hatud/customer_accounts/${PAX}`), { passHash: null, passSalt: null, passAlgo: null, password: null })));
await check("customer cannot store password data on the account record", () => assertFails(update(ref(customer, `e_hatud/customer_accounts/${PAX}`), { passHash: "h" })));
await check("customer account create with a password field is rejected", () => assertFails(set(ref(other, "e_hatud/customer_accounts/PAX-9170000009"), { ...pax, id: "PAX-9170000009", password: "secret" })));
await check("customer cannot unsuspend self", () => assertFails(update(ref(customer, `e_hatud/customer_accounts/${PAX}`), { suspended: false })));
await check("admin suspends customer", () => assertSucceeds(update(ref(admin, `e_hatud/customer_accounts/${PAX}`), { suspended: true, accountStatus: "suspended", suspendedAtMs: 3 })));
const rdr = { id: RDR, role: "rider", name: "R", phone: "09170000001", motor: "M", plate: "P", approvalStatus: "pending", suspended: false };
const regRider = (db, acc, claim = acc.phone, owner = acc.id) => update(ref(db, "e_hatud"), { [`rider_accounts/${acc.id}`]: acc, ...(claim ? { [`rider_phones/${claim}`]: owner } : {}) });
await check("rider account without claiming its number is refused", () => assertFails(set(ref(rider, `e_hatud/rider_accounts/${RDR}`), rdr)));
await check("rider registers (pending) + claims its number in one write", () => assertSucceeds(regRider(rider, rdr)));
await check("rider cannot register pre-approved", () => assertFails(regRider(other, { ...rdr, id: "RDR-2", phone: "09170000002", approvalStatus: "approved" })));

console.log("1 mobile number = max 1 Rider account (database-enforced)");
await check("second rider on the same number is refused", () => assertFails(regRider(other, { ...rdr, id: "RDR-3" })));
await check("second rider cannot take over the number's claim", () => assertFails(set(ref(other, "e_hatud/rider_phones/09170000001"), "RDR-3")));
await check("rider with a non-normalized number (+63 / 63 / 9XX…) is refused", async () => {
  await assertFails(regRider(other, { ...rdr, id: "RDR-4", phone: "639170000004" }));
  await assertFails(regRider(other, { ...rdr, id: "RDR-5", phone: "9170000005" }));
  await assertFails(regRider(other, { ...rdr, id: "RDR-6", phone: "+63 917 000 0006" }, "09170000006"));
});
await check("claim must point to a rider with exactly that number", () => assertFails(regRider(other, { ...rdr, id: "RDR-7", phone: "09170000007" }, "09170000008")));
await check("claim for a rider that is not being created is refused", () => assertFails(set(ref(other, "e_hatud/rider_phones/09170000009"), "RDR-NOPE")));
await check("a different number registers fine", () => assertSucceeds(regRider(other, { ...rdr, id: "RDR-8", phone: "09170000008" })));
await check("non-admin cannot delete a number claim", () => assertFails(remove(ref(other, "e_hatud/rider_phones/09170000008"))));
await check("rider re-saving the same phone value is allowed", () => assertSucceeds(update(ref(rider, `e_hatud/rider_accounts/${RDR}`), { phone: "09170000001", avatar: "x" })));
await check("rider cannot change the phone number after registration", () => assertFails(update(ref(rider, `e_hatud/rider_accounts/${RDR}`), { phone: "09170000099" })));
await check("rider cannot remove the phone number", () => assertFails(update(ref(rider, `e_hatud/rider_accounts/${RDR}`), { phone: null })));
await check("anyone signed in can read a number claim (registration pre-check)", () => assertSucceeds(get(ref(other, "e_hatud/rider_phones/09170000001"))));
await check("admin frees a number when deleting that rider (multi-path)", () => assertSucceeds(update(ref(admin, "e_hatud"), { "rider_accounts/RDR-8": null, "rider_phones/09170000008": null })));
await check("after admin frees it, the number can be registered again", () => assertSucceeds(regRider(other, { ...rdr, id: "RDR-9", phone: "09170000008" })));
await check("admin backfills a claim for an older rider", () => assertSucceeds(set(ref(admin, "e_hatud/rider_phones/09180000000"), "RDR-OLD")));
await check("rider updates own profile field (multi-path)", () => assertSucceeds(update(ref(rider), { [`e_hatud/rider_accounts/${RDR}/avatar`]: "data:" })));
await check("rider cannot self-approve", () => assertFails(update(ref(rider, `e_hatud/rider_accounts/${RDR}`), { approvalStatus: "approved" })));
await check("admin approves rider", () => assertSucceeds(update(ref(admin, `e_hatud/rider_accounts/${RDR}`), { approvalStatus: "approved", approvalUpdatedAtMs: 4 })));
await check("admin deletes rider account + presence", async () => {
  await assertSucceeds(remove(ref(admin, `e_hatud/rider_accounts/${RDR}`)));
  await assertSucceeds(remove(ref(admin, `e_hatud/riders/${RDR}`)));
  await assertSucceeds(remove(ref(admin, `e_hatud/online_riders/${RDR}`)));
});
await check("admin permanent delete: one atomic multi-path update + tombstone", async () => {
  await assertSucceeds(set(ref(admin, `e_hatud/rider_accounts/${RDR}`), { id: RDR, name: "R", phone: "0917", approvalStatus: "approved" }));
  await assertSucceeds(set(ref(rider, `e_hatud/riders/${RDR}`), { id: RDR, isOnline: true, lastSeenMs: 7 }));
  await assertSucceeds(set(ref(rider, `e_hatud/online_riders/${RDR}`), { id: RDR, isOnline: true, lastSeenMs: 7 }));
  await assertSucceeds(update(ref(admin), {
    [`e_hatud/rider_accounts/${RDR}`]: null,
    [`e_hatud/accounts/${RDR}`]: null,
    [`e_hatud/riders/${RDR}`]: null,
    [`e_hatud/online_riders/${RDR}`]: null,
    [`e_hatud/rider_active/${RDR}`]: null,
    [`e_hatud/deleted_accounts/${RDR}`]: { role: "rider", phoneDigits: "0917", deletedAtMs: 8, deletedBy: "admin" }
  }));
  const gone = (await get(ref(admin, `e_hatud/rider_accounts/${RDR}`))).exists() || (await get(ref(admin, `e_hatud/riders/${RDR}`))).exists();
  if (gone) throw new Error("records still present after delete");
});
await check("apps can read a tombstone by id", () => assertSucceeds(get(ref(rider, `e_hatud/deleted_accounts/${RDR}`))));
await check("apps cannot list tombstones", () => assertFails(get(ref(rider, "e_hatud/deleted_accounts"))));
await check("apps cannot write or clear a tombstone", async () => {
  await assertFails(set(ref(rider, `e_hatud/deleted_accounts/${RDR}`), null));
  await assertFails(set(ref(customer, `e_hatud/deleted_accounts/${PAX}`), { deletedAtMs: 1 }));
});
await check("non-admin multi-path delete is rejected atomically", () => assertFails(update(ref(other), {
  [`e_hatud/customer_accounts/${PAX}`]: null,
  [`e_hatud/deleted_accounts/${PAX}`]: { deletedAtMs: 9 }
})));

console.log("Credentials");
const H = "A".repeat(43) + "=", S = "B".repeat(22) + "==", ALG = "pbkdf2-sha256-120k";
const cred = (extra = {}) => ({ role: "passenger", passHash: H, passSalt: S, passAlgo: ALG, mustChange: false, updatedAtMs: 1, ...extra });
await check("client creates its hashed credential once", () => assertSucceeds(set(ref(customer, `e_hatud/credentials/${PAX}`), cred())));
await check("client reads one credential by id", () => assertSucceeds(get(ref(customer, `e_hatud/credentials/${PAX}`))));
await check("clients cannot list credentials", () => assertFails(get(ref(customer, "e_hatud/credentials"))));
await check("guest cannot read a credential", () => assertFails(get(ref(guest, `e_hatud/credentials/${PAX}`))));
await check("another client cannot overwrite an existing credential", () => assertFails(set(ref(other, `e_hatud/credentials/${PAX}`), cred({ passHash: "C".repeat(43) + "=" }))));
await check("credential must be a PBKDF2 hash (no plain text)", () => assertFails(set(ref(other, "e_hatud/credentials/PAX-1"), { role: "passenger", passHash: "hunter2", passSalt: S, passAlgo: ALG })));
await check("credential rejects extra fields", () => assertFails(set(ref(other, "e_hatud/credentials/PAX-2"), { ...cred(), password: "x" })));
await check("client cannot issue itself a temp-password marker", () => assertFails(set(ref(other, "e_hatud/credentials/PAX-3"), cred({ tempIssuedAtMs: 1 }))));
await check("admin issues a temporary password (mustChange) + audit", async () => {
  await assertSucceeds(set(ref(admin, `e_hatud/credentials/${PAX}`), cred({ mustChange: true, tempIssuedAtMs: 2, tempIssuedBy: ADMIN_UID })));
  await assertSucceeds(push(ref(admin, "e_hatud/admin_audit"), { action: "password_reset", accountId: PAX, role: "passenger", atMs: 2, by: ADMIN_UID }));
});
await check("clients cannot read the admin audit", () => assertFails(get(ref(customer, "e_hatud/admin_audit"))));
await check("user replaces the temporary password (mustChange true -> false)", () => assertSucceeds(set(ref(customer, `e_hatud/credentials/${PAX}`), cred({ passHash: "D".repeat(43) + "=" }))));
await check("after that the credential is locked again", () => assertFails(set(ref(other, `e_hatud/credentials/${PAX}`), cred({ passHash: "E".repeat(43) + "=" }))));

console.log("Forgot Password / PIN (verified reset)");
const rst = (extra = {}) => cred({ passHash: "F".repeat(43) + "=", resetAtMs: 9, resetName: "P", resetPhone: "09171234567", ...extra });
await check("reset with the registered name + mobile replaces the passenger credential", () => assertSucceeds(set(ref(other, `e_hatud/credentials/${PAX}`), rst())));
await check("reset with a wrong name is refused", () => assertFails(set(ref(other, `e_hatud/credentials/${PAX}`), rst({ resetName: "Someone Else" }))));
await check("reset with a wrong mobile is refused", () => assertFails(set(ref(other, `e_hatud/credentials/${PAX}`), rst({ resetPhone: "09990000000" }))));
await check("reset without proof fields is refused", () => assertFails(set(ref(other, `e_hatud/credentials/${PAX}`), cred({ passHash: "G".repeat(43) + "=", resetAtMs: 9 }))));
await check("reset cannot claim the rider role for a passenger id", () => assertFails(set(ref(other, `e_hatud/credentials/${PAX}`), rst({ role: "rider", resetPlate: "X" }))));
await check("reset cannot set mustChange", () => assertFails(set(ref(other, `e_hatud/credentials/${PAX}`), rst({ mustChange: true }))));
const RDR2 = "RDR-1797000000999";
await assertSucceeds(set(ref(admin, `e_hatud/rider_accounts/${RDR2}`), { id: RDR2, role: "rider", name: "Kuya Jun", phone: "09170000099", motor: "Honda", plate: "ABC 123", approvalStatus: "approved", createdAtMs: 1 }));
await assertSucceeds(set(ref(rider, `e_hatud/credentials/${RDR2}`), cred({ role: "rider" })));
const rrst = (extra = {}) => cred({ role: "rider", passHash: "J".repeat(43) + "=", resetAtMs: 9, resetName: "Kuya Jun", resetPhone: "09170000099", resetPlate: "ABC 123", ...extra });
await check("rider reset with name + mobile + plate succeeds", () => assertSucceeds(set(ref(other, `e_hatud/credentials/${RDR2}`), rrst())));
await check("rider reset with a wrong plate is refused", () => assertFails(set(ref(other, `e_hatud/credentials/${RDR2}`), rrst({ resetPlate: "ZZZ 999" }))));
await check("rider reset without a plate is refused", () => assertFails(set(ref(other, `e_hatud/credentials/${RDR2}`), rrst({ resetPlate: null }))));
await check("reset for an account that does not exist is refused", () => assertFails(set(ref(other, "e_hatud/credentials/PAX-0000000000"), rst()).then(() => set(ref(other, "e_hatud/credentials/PAX-0000000000"), rst({ passHash: "K".repeat(43) + "=" })))));
await check("admin reads all credentials (migration)", () => assertSucceeds(get(ref(admin, "e_hatud/credentials"))));
await check("rider account cannot hold a plain-text password", () => assertFails(update(ref(rider, `e_hatud/rider_accounts/${RDR}`), { password: "1234" })));
await check("rider legacy password can be removed (null)", () => assertSucceeds(update(ref(rider, `e_hatud/rider_accounts/${RDR}`), { password: null })));
await check("admin moves a legacy password into credentials (multi-path)", () => assertSucceeds(update(ref(admin), { [`e_hatud/credentials/${RDR}`]: cred({ role: "rider" }), [`e_hatud/rider_accounts/${RDR}/password`]: null })));

console.log("Admin controls");
await check("non-admin cannot change fares", () => assertFails(set(ref(customer, "e_hatud/fareConfig"), { baseFare: 1 })));
await check("admin changes fares", () => assertSucceeds(set(ref(admin, "e_hatud/fareConfig"), { baseFare: 100, ratePerKm: 10, timeRatePerMin: 1 })));
await check("admin toggles maintenance", () => assertSucceeds(set(ref(admin, "e_hatud/maintenance"), { enabled: false, updatedAtMs: 5 })));
await check("admin publishes release + bumps app_version", async () => {
  await assertSucceeds(set(ref(admin, "e_hatud/appRelease"), { version: "v1.0.17", target: "all", resetId: "r", updatedAtMs: 6, clearCaches: true }));
  await assertSucceeds(runTransaction(ref(admin, "e_hatud/app_version"), (v) => (Number(v) || 0) + 1));
});
await check("clients read app_version / maintenance / fareConfig", async () => {
  await assertSucceeds(get(ref(rider, "e_hatud/app_version")));
  await assertSucceeds(get(ref(customer, "e_hatud/maintenance")));
  await assertSucceeds(get(ref(customer, "e_hatud/fareConfig")));
});
await check("customer sends feedback (create only)", () => assertSucceeds(set(ref(customer, "e_hatud/feedbacks/FB-1"), { type: "Suggestion", message: "hi", status: "unread" })));
await check("customer cannot overwrite feedback", () => assertFails(set(ref(other, "e_hatud/feedbacks/FB-1"), { message: "x" })));
await check("customer cannot read feedback", () => assertFails(get(ref(customer, "e_hatud/feedbacks"))));
await check("admin marks feedback read", () => assertSucceeds(update(ref(admin, "e_hatud/feedbacks/FB-1"), { status: "read" })));

await env.cleanup();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
