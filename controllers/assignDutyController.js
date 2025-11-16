// controllers/assignments.js
const mongoose = require('mongoose');
const Faculty = require('../models/faculty');
const Hostel = require('../models/hostel');
const Group = require('../models/group');
const DutyAssignment = require('../models/dutyAssignment');
const xlsx = require('xlsx');
const fs = require('fs');
const path = require('path');

/** Utility helpers */
const daysBetweenInclusive = (start, end) => Math.floor((end - start) / (1000 * 60 * 60 * 24)) + 1;
const dateSeq = (start, len) => Array.from({ length: len }, (_, i) => new Date(start.getTime() + i * 86400000));

/** Convert assignments JSON to XLSX file (adds one blank row between different dates) */
const assignmentsToExcel = (assignmentsByGroup) => {
    const wb = xlsx.utils.book_new();

    const headers = [
        "Date", "Hostel", "Room", "Employee Code", "Title", "Employee Name", "Designation",
        "Org Unit", "Employee Group", "Gender", "Personal Email id", "OFFICIAL Email id", "Mobile"
    ];

    for (const [groupName, records] of Object.entries(assignmentsByGroup)) {
        // Sort records by date to be safe
        const recsSorted = [...records].sort((a, b) => new Date(a.date) - new Date(b.date));

        const aoa = [];
        aoa.push(headers);

        let prevDateStr = null;

        for (const rec of recsSorted) {
            const dateObj = new Date(rec.date);
            const dateStr = isNaN(dateObj.getTime()) ? "" : dateObj.toLocaleDateString("en-GB"); // dd/mm/yyyy
            // Insert one blank row between dates (but not before first date)
            if (prevDateStr !== null && dateStr !== prevDateStr) {
                aoa.push(Array(headers.length).fill(""));
            }

            const hostel = rec.hostel || "";
            const roomRange = rec.roomRange || "";

            const facs = rec.faculty || [];
            facs.forEach((f, idx) => {
                const row = [];
                if (idx === 0) {
                    row.push(dateStr, hostel, roomRange);
                } else {
                    row.push("", "", "");
                }
                row.push(
                    f.employeeCode || (f._id ? String(f._id) : ""),
                    f.title || "",
                    f.name || "",
                    f.designation || "",
                    f.orgUnit || "",
                    f.employeeGroup || "",
                    f.gender || "",
                    f.personalEmail || "",
                    f.officialEmail || "",
                    f.mobile || ""
                );
                aoa.push(row);
            });

            // If no faculty (slot empty), still write an empty row showing date/hostel/room but blanks for person
            if (facs.length === 0) {
                aoa.push([dateStr, hostel, roomRange, "", "", "", "", "", "", "", "", "", ""]);
            }

            prevDateStr = dateStr;
        }

        const ws = xlsx.utils.aoa_to_sheet(aoa);
        const sheetName = (groupName || "Group").substring(0, 31);
        xlsx.utils.book_append_sheet(wb, ws, sheetName);
    }

    // Save file to /tmp or downloads path
    const filePath = path.join(__dirname, "../downloads", `assignments_${Date.now()}.xlsx`);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    xlsx.writeFile(wb, filePath);
    return filePath;
};

/** Faculty buckets grouped by orgUnit and Teaching/NonTeaching (in-memory lists) */
const buildFacultyBuckets = (facultyList) => {
    const map = new Map();
    const getLastDutyTime = (f) => (!f.lastDuty?.date ? 0 : new Date(f.lastDuty.date).getTime() || 0);
    for (const f of facultyList) {
        const key = f.orgUnit || '__UNKNOWN__';
        if (!map.has(key)) map.set(key, { Teaching: [], NonTeaching: [] });
        const bucket = map.get(key);
        const target = f.employeeGroup?.toLowerCase() === 'teaching' ? 'Teaching' : 'NonTeaching';
        bucket[target].push(f);
    }
    for (const b of map.values()) {
        b.Teaching.sort((a, b) => getLastDutyTime(a) - getLastDutyTime(b));
        b.NonTeaching.sort((a, b) => getLastDutyTime(a) - getLastDutyTime(b));
    }
    return map;
};

/** Allocate hostel days proportionally by rooms (Largest Remainder) */
const allocateDaysProportional = (hostels, totalDays) => {
    const totalRooms = hostels.reduce((s, h) => s + (h.numberOfRooms || 0), 0);
    if (!totalRooms) {
        const per = Math.floor(totalDays / hostels.length);
        const rem = totalDays - per * hostels.length;
        const out = new Map();
        for (let i = 0; i < hostels.length; i++) out.set(hostels[i].name, per + (i < rem ? 1 : 0));
        return out;
    }
    const quotas = hostels.map(h => ((h.numberOfRooms || 0) / totalRooms) * totalDays);
    const floors = quotas.map(q => Math.floor(q));
    let allocated = floors.reduce((s, x) => s + x, 0);
    const remainders = quotas.map((q, i) => ({ idx: i, rem: q - floors[i] })).sort((a, b) => b.rem - a.rem);
    const out = new Map(hostels.map((h, i) => [h.name, floors[i]]));
    let ri = 0;
    while (allocated < totalDays) {
        const target = remainders[ri].idx;
        out.set(hostels[target].name, out.get(hostels[target].name) + 1);
        allocated++; ri = (ri + 1) % remainders.length;
    }
    return out;
};

/** Split a numeric range [start..end] into k contiguous chunks (distribute remainder to earlier chunks) */
const splitRangeIntoChunks = (start, end, k) => {
    if (k <= 0) return [];
    const total = end - start + 1;
    const base = Math.floor(total / k);
    let rem = total % k;
    const chunks = [];
    let cur = start;
    for (let i = 0; i < k; i++) {
        const size = base + (rem > 0 ? 1 : 0);
        if (rem > 0) rem--;
        if (size <= 0) {
            chunks.push(null);
        } else {
            chunks.push({ start: cur, end: cur + size - 1 });
            cur += size;
        }
    }
    return chunks.filter(c => c);
};

/** Slice rooms into k chunks (used earlier to slice whole hostel across its allocated days) */
const sliceRooms = (n, k) => {
    if (k <= 0) return [];
    const base = Math.floor(n / k);
    let rem = n % k;
    const slices = [];
    let cur = 1;
    for (let i = 0; i < k; i++) {
        const size = base + (rem > 0 ? 1 : 0);
        if (rem > 0) rem--;
        if (size > 0) {
            slices.push({ start: cur, end: cur + size - 1 });
            cur += size;
        }
    }
    return slices;
};

/**
 * NEW: Build balanced hostel sequence (spread each hostel's quota evenly over totalDays)
 * - hostelDaysMap: Map(hostelName => quotaDays)
 * - totalDays: integer
 * returns array length totalDays where each entry is a hostelName
 */
const buildBalancedHostelSequence = (hostelDaysMap, totalDays) => {
    // Convert to array of { name, quota }
    const hostels = [...hostelDaysMap.entries()].map(([name, quota]) => ({ name, quota }));
    // slots to fill
    const slots = new Array(totalDays).fill(null);

    // Sort hostels by descending quota (place large quotas first to allow even spacing)
    hostels.sort((a, b) => b.quota - a.quota);

    for (const { name, quota } of hostels) {
        if (!quota || quota <= 0) continue;
        const interval = totalDays / quota;

        for (let i = 0; i < quota; i++) {
            // ideal center position for the i-th occurrence of this hostel
            let ideal = Math.floor(i * interval + interval / 2);
            if (ideal < 0) ideal = 0;
            if (ideal >= totalDays) ideal = totalDays - 1;

            // if ideal occupied, search nearest empty slot
            if (slots[ideal] === null) {
                slots[ideal] = name;
                continue;
            }

            // search radius expanding outward, prefer the nearest available slot
            let placed = false;
            for (let d = 1; d < totalDays && !placed; d++) {
                const left = ideal - d;
                const right = ideal + d;
                // try left first then right (keeps distribution symmetric)
                if (left >= 0 && slots[left] === null) {
                    slots[left] = name;
                    placed = true;
                    break;
                }
                if (right < totalDays && slots[right] === null) {
                    slots[right] = name;
                    placed = true;
                    break;
                }
            }
            // If still not placed (rare), find any empty slot
            if (!placed) {
                for (let j = 0; j < totalDays; j++) {
                    if (slots[j] === null) {
                        slots[j] = name;
                        placed = true;
                        break;
                    }
                }
            }
        }
    }

    // If any slot remains null (should not happen because quotas sum to totalDays),
    // fill them by cycling hostels (fallback safety).
    if (slots.some(s => s === null)) {
        let idx = 0;
        for (let i = 0; i < totalDays; i++) {
            if (slots[i] === null) {
                slots[i] = hostels[idx % hostels.length].name;
                idx++;
            }
        }
    }

    return slots;
};

/**
 * Helpers to pick individual faculty (respecting in-memory rotation and NOT reusing faculty in same month)
 * facultyBuckets: Map(orgUnit => {Teaching:[], NonTeaching:[]})
 * schools: array of school keys
 *
 * IMPORTANT: these functions REMOVE the chosen faculty from the in-memory buckets so they will not be re-assigned again
 * during this run (i.e. this month).
 */
const pickFacultyOfType = (facultyBuckets, schools, type, usedSet) => {
    for (const s of schools) {
        const bucket = facultyBuckets.get(s);
        if (!bucket) continue;
        const list = type === 'Teaching' ? bucket.Teaching : bucket.NonTeaching;
        for (let i = 0; i < list.length; i++) {
            const candidate = list[i];
            if (usedSet.has(String(candidate._id))) continue;
            // REMOVE from pool permanently for this run (no re-insertion)
            list.splice(i, 1);
            usedSet.add(String(candidate._id));
            return candidate;
        }
    }
    return null;
};

/** pick any available faculty (any type) and remove them from pool so they won't be reused in the month */
const pickAnyFaculty = (facultyBuckets, usedSet) => {
    for (const bucket of facultyBuckets.values()) {
        for (const listName of ['Teaching', 'NonTeaching']) {
            const list = bucket[listName];
            for (let i = 0; i < list.length; i++) {
                const candidate = list[i];
                if (usedSet.has(String(candidate._id))) continue;
                // REMOVE from pool permanently
                list.splice(i, 1);
                usedSet.add(String(candidate._id));
                return candidate;
            }
        }
    }
    return null;
};

/** Build slots for a day:
 *  n = numberOfFacutlyPerDay
 *  pairs = floor(n/2)  -> each pair corresponds to one slot (pair-slot)
 *  singles = n % 2 -> each single corresponds to one slot (single-slot)
 */
const buildDaySlotsDescriptor = (n) => {
    const pairs = Math.floor(n / 2);
    const singles = n % 2;
    const slots = [];
    for (let i = 0; i < pairs; i++) slots.push({ type: 'pair' });
    if (singles) slots.push({ type: 'single' });
    return slots;
};

/** Main assignment */
const assignDuties = async (req, res) => {
    const session = await mongoose.startSession();
    try {
        const { startDate, endDate, gender, excludedGroups = [], excludedSchools = [], excludedHostels = [] } = req.body;
        if (!startDate || !endDate || !gender) return res.status(400).json({ message: "Missing fields" });

        const start = new Date(startDate), end = new Date(endDate);
        const totalDays = daysBetweenInclusive(start, end);
        if (totalDays <= 0) return res.status(400).json({ message: "Invalid dates" });

        const groups = await Group.find({ type: new RegExp(`^${gender}$`, 'i'), name: { $nin: excludedGroups } }).lean();
        if (!groups.length) return res.status(404).json({ message: "No groups" });

        const hostelsAll = await Hostel.find({ type: new RegExp(`^${gender}$`, 'i'), name: { $nin: excludedHostels } }).lean();
        const faculties = await Faculty.find({ gender: new RegExp(`^${gender}$`, 'i'), orgUnit: { $nin: excludedSchools } });
        if (!faculties.length) return res.status(404).json({ message: "No faculty" });

        // in-memory rotation buckets (faculty pools)
        const buckets = buildFacultyBuckets(faculties);

        // Start transaction
        session.startTransaction();

        const bulkDutyOps = [];
        // record last duty for faculty to bulk update at end
        const facultyLastDutyMap = new Map();
        const assignmentsByGroup = {};

        for (const g of groups) {
            const hostels = hostelsAll.filter(h => (g.hostelName || []).includes(h.name));
            if (!hostels.length) continue;

            const hostelDaysMap = allocateDaysProportional(hostels, totalDays);

            // per-hostel day-slices (used across days)
            const hostelSlices = new Map();
            for (const h of hostels) {
                const dpi = Math.max(1, hostelDaysMap.get(h.name) || 0);
                hostelSlices.set(h.name, sliceRooms(h.numberOfRooms || 0, dpi));
            }

            // Use balanced distribution here instead of greedy rotation
            const sequence = buildBalancedHostelSequence(hostelDaysMap, totalDays);
            const dates = dateSeq(start, totalDays);

            assignmentsByGroup[g.name] = [];

            for (let dayIndex = 0; dayIndex < totalDays; dayIndex++) {
                const date = dates[dayIndex];
                const hostelName = sequence[dayIndex];
                if (!hostelName) continue;
                const hostel = hostels.find(h => h.name === hostelName);
                if (!hostel) continue;

                const slicesForHostel = hostelSlices.get(hostelName) || [];
                const daySlice = slicesForHostel.shift();
                if (!daySlice) continue;

                // build slots and chunk the day's slice
                const numFac = g.numberOfFacutlyPerDay || 1;
                const slotsDesc = buildDaySlotsDescriptor(numFac);
                const chunkCount = slotsDesc.length;
                const chunkRanges = splitRangeIntoChunks(daySlice.start, daySlice.end, chunkCount);

                // usedToday avoids assigning same person twice in the same day (as another safety)
                const usedToday = new Set();

                // priority lists
                const assocSchools = (hostel.associatedSchools && hostel.associatedSchools.length) ? hostel.associatedSchools.slice() : Array.from(buckets.keys());
                const nonAssoc = (hostel.nonAssociatedSchools && hostel.nonAssociatedSchools.length) ? hostel.nonAssociatedSchools.slice() : Array.from(buckets.keys()).filter(k => !assocSchools.includes(k));

                for (let slotIdx = 0; slotIdx < chunkCount; slotIdx++) {
                    const slot = slotsDesc[slotIdx];
                    const chunk = chunkRanges[slotIdx];
                    if (!chunk) continue;

                    let assignedFacultyObjects = [];

                    if (slot.type === 'pair') {
                        let teach = pickFacultyOfType(buckets, assocSchools, 'Teaching', usedToday)
                            || pickFacultyOfType(buckets, nonAssoc, 'Teaching', usedToday)
                            || null;
                        let nonteach = pickFacultyOfType(buckets, assocSchools, 'NonTeaching', usedToday)
                            || pickFacultyOfType(buckets, nonAssoc, 'NonTeaching', usedToday)
                            || null;

                        // If couldn't get both (not enough), try any available distinct people (still removing them)
                        if (!teach || !nonteach) {
                            if (!teach) teach = pickAnyFaculty(buckets, usedToday);
                            if (!nonteach) nonteach = pickAnyFaculty(buckets, usedToday);
                        }

                        if (teach) assignedFacultyObjects.push(teach);
                        if (nonteach) assignedFacultyObjects.push(nonteach);

                    } else { // single slot
                        let single = pickFacultyOfType(buckets, assocSchools, 'Teaching', usedToday)
                            || pickFacultyOfType(buckets, nonAssoc, 'Teaching', usedToday)
                            || pickFacultyOfType(buckets, assocSchools, 'NonTeaching', usedToday)
                            || pickFacultyOfType(buckets, nonAssoc, 'NonTeaching', usedToday)
                            || pickAnyFaculty(buckets, usedToday);

                        if (single) assignedFacultyObjects.push(single);
                    }

                    // transform to plain object for saving & excel
                    const facultyForDoc = assignedFacultyObjects.map(f => ({
                        _id: f._id,
                        employeeCode: f.employeeCode,
                        title: f.title,
                        name: f.name,
                        designation: f.designation,
                        orgUnit: f.orgUnit,
                        employeeGroup: f.employeeGroup,
                        gender: f.gender,
                        personalEmail: f.personalEmail,
                        officialEmail: f.officialEmail,
                        mobile: f.mobile
                    }));

                    const roomRange = `${chunk.start}-${chunk.end}`;
                    const doc = {
                        school: facultyForDoc[0]?.orgUnit || "UNKNOWN",
                        date,
                        group: g.name,
                        hostel: hostelName,
                        startRoom: chunk.start,
                        endRoom: chunk.end,
                        roomRange,
                        faculty: facultyForDoc
                    };

                    // queue insert op
                    bulkDutyOps.push({ insertOne: { document: doc } });

                    // mark faculty lastDuty for bulk update (and this acts as storage of removed faculty)
                    for (const f of facultyForDoc) {
                        facultyLastDutyMap.set(String(f._id), {
                            _id: f._id,
                            date,
                            hostel: hostelName,
                            roomAlloted: roomRange,
                            numberOfRooms: chunk.end - chunk.start + 1
                        });
                    }

                    // build assignments JSON for excel generation
                    assignmentsByGroup[g.name].push({
                        date,
                        hostel: hostelName,
                        roomRange,
                        faculty: facultyForDoc
                    });
                } // end slots
            } // end days
        } // end groups

        // build faculty bulk update ops from map
        const bulkFacultyOps = [];
        for (const [fid, lastDuty] of facultyLastDutyMap.entries()) {
            bulkFacultyOps.push({
                updateOne: {
                    filter: { _id: lastDuty._id },
                    update: { $set: { lastDuty: { date: lastDuty.date, hostel: lastDuty.hostel, roomAlloted: lastDuty.roomAlloted, numberOfRooms: lastDuty.numberOfRooms } } }
                }
            });
        }

        // write in bulk (outside loops) — attach session
        if (bulkDutyOps.length) await DutyAssignment.bulkWrite(bulkDutyOps, { session });
        if (bulkFacultyOps.length) await Faculty.bulkWrite(bulkFacultyOps, { session });

        await session.commitTransaction();
        session.endSession();

        // convert to Excel and send download
        const filePath = assignmentsToExcel(assignmentsByGroup);
        return res.download(filePath, "assignments.xlsx", (err) => {
            // best-effort cleanup
            try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch (e) { /* ignore */ }
            if (err) console.error("download error:", err);
        });

    } catch (err) {
        await session.abortTransaction().catch(() => { });
        session.endSession();
        console.error(err);
        return res.status(500).json({ ok: false, error: err.message || String(err) });
    }
};

module.exports = { assignDuties };
