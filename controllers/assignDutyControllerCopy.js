// controllers/assignments.js
const mongoose = require('mongoose');
const Faculty = require('../models/faculty');
const Hostel = require('../models/hostel');
const Group = require('../models/group');
const DutyAssignment = require('../models/dutyAssignment');
const e = require('express');

const PLANNING_DAYS = 30;

/** MAIN CONTROLLER */
const assignDuties = async (req, res) => {
    const session = await mongoose.startSession();

    try {
        const {
            startDate,
            endDate,
            gender,
            excludedGroups = [],
            excludedSchools = [],
            excludedHostels = []
        } = req.body;

        if (!startDate || !endDate || !gender) {
            return res.status(400).json({ message: "Missing required fields" });
        }

        const start = new Date(startDate);
        const end = new Date(endDate);
        const totalDays =
            Math.ceil((end - start) / (1000 * 60 * 60 * 24)) + 1;

        /** FETCH MASTER DATA */
        const groups = await Group.find({
            type: new RegExp(`^${gender}$`, 'i'),
            name: { $nin: excludedGroups }
        }).lean();

        const hostels = await Hostel.find({
            type: new RegExp(`^${gender}$`, 'i'),
            name: { $nin: excludedHostels }
        }).lean();

        const faculties = await Faculty.find({
            gender: new RegExp(`^${gender}$`, 'i'),
            orgUnit: { $nin: excludedSchools }
        }).lean();

        if (!groups.length || !hostels.length || !faculties.length) {
            return res.status(404).json({ message: "Insufficient data" });
        }

        /* -------- RESUME LOGIC -------- */

        const hostelNames = hostels.map(h => h.name);

        const lastAssignments = await DutyAssignment.aggregate([
            { $match: { hostel: { $in: hostelNames } } },
            { $sort: { date: -1, createdAt: -1 } },
            {
                $group: {
                    _id: "$hostel",
                    lastEndRoom: { $first: "$endRoom" }
                }
            }
        ]);

        const lastRoomMap = new Map();
        for (const row of lastAssignments) {
            lastRoomMap.set(row._id, row.lastEndRoom);
        }

        const hostelState = new Map();
        for (const h of hostels) {
            const lastRoom = lastRoomMap.get(h.name) || 0;
            hostelState.set(h.name, {
                ...h,
                nextRoom: lastRoom + 1
            });
        }

        /* ---------------- HELPERS ---------------- */

        const isWeekend = (date) => {
            const d = date.getDay();
            return d === 0 || d === 6;
        };

        const isOnLeave = (faculty, date) =>
            (faculty.leave || []).some(l =>
                date >= new Date(l.startDate) && date <= new Date(l.endDate)
            );

        // 🔹 NEW: simulate room allocation (NO mutation)
        const simulateHostelRooms = (hostel) => {
            const assignedSoFar = hostel.nextRoom - 1;
            const remainingRooms = hostel.numberOfRooms - assignedSoFar;
            if (remainingRooms <= 0) return null;

            const roomsToday = Math.ceil(remainingRooms / PLANNING_DAYS);

            return {
                hostelName: hostel.name,
                startRoom: hostel.nextRoom,
                endRoom: Math.min(
                    hostel.nextRoom + roomsToday - 1,
                    hostel.numberOfRooms
                )
            };
        };

        // 🔹 NEW: collision check
        const collidesWithLastDuty = (faculty, simulatedPlans) => {
            if (!faculty.lastDuty?.roomRange) return false;

            const [lastStart, lastEnd] =
                faculty.lastDuty.roomRange.split('-').map(Number);

            return simulatedPlans.some(p =>
                !(p.endRoom < lastStart || p.startRoom > lastEnd)
            );
        };

        const pickFacultiesForGroup = ({
            group,
            date,
            simulatedHostelPlans,
            alreadyAssignedToday,
            alreadyAssignedThisMonth,
            facultyUpdateMap
        }) => {
            const selected = [];
            const weekend = isWeekend(date);

            for (let i = 0; i < faculties.length; i++) {
                if (selected.length === group.numberOfFacutlyPerDay) break;

                const faculty = faculties[i];
                const fid = faculty._id.toString();

                if (alreadyAssignedToday.has(fid)) continue;
                if (alreadyAssignedThisMonth.has(fid)) continue;
                if (collidesWithLastDuty(faculty, simulatedHostelPlans)) continue;

                // weekend soft rule
                if (weekend && faculty.lastWeekEndDuty?.date) {
                    const someoneNeverDidWeekend = faculties.some(f =>
                        !f.lastWeekEndDuty?.date &&
                        !alreadyAssignedThisMonth.has(f._id.toString())
                    );
                    if (someoneNeverDidWeekend) continue;
                }

                // ✅ SELECT
                selected.push(faculty);
                alreadyAssignedToday.add(fid);
                alreadyAssignedThisMonth.add(fid);

                facultyUpdateMap.set(fid, {
                    lastDuty: faculty.lastDuty,
                    lastWeekEndDuty: faculty.lastWeekEndDuty
                });

                // 🔁 ROTATE QUEUE (THIS IS THE KEY LINE)
                faculties.splice(i, 1);   // remove from current position
                faculties.push(faculty); // push to end
                i--; // adjust index because array shrank
            }

            return selected;
        };


        /* ---------------- ASSIGNMENT LOGIC ---------------- */

        const facultyUpdateMap = new Map();
        let alreadyAssignedThisMonth = new Set();

        const response = [];
        const bulkDutyOps = [];

        session.startTransaction();

        let currentDate = new Date(start);
        let currentMonth = currentDate.getMonth();

        for (let dayIndex = 0; dayIndex < totalDays; dayIndex++) {

            if (currentDate.getMonth() !== currentMonth) {
                alreadyAssignedThisMonth.clear();
                currentMonth = currentDate.getMonth();
            }

            const alreadyAssignedToday = new Set();
            const dateStr = currentDate.toISOString().split('T')[0];

            for (const group of groups) {

                const groupHostels = (group.hostelName || [])
                    .map(hn => hostelState.get(hn))
                    .filter(Boolean);

                if (!groupHostels.length) continue;

                // 🔹 NEW: simulate all hostel rooms first
                const simulatedHostelPlans = [];
                for (const hostel of groupHostels) {
                    const plan = simulateHostelRooms(hostel);
                    if (plan) simulatedHostelPlans.push(plan);
                }

                console.log(`Date: ${dateStr}, Group: ${group.name}, Simulated Plans:`, simulatedHostelPlans);

                const facultiesForDay = pickFacultiesForGroup({
                    group,
                    date: currentDate,
                    simulatedHostelPlans,
                    alreadyAssignedToday,
                    alreadyAssignedThisMonth,
                    facultyUpdateMap
                });

                const fCount = facultiesForDay.length;
                // if (!fCount) continue;

                let groupEntry = response.find(g => g.groupName === group.name);
                if (!groupEntry) {
                    groupEntry = { groupName: group.name, assignments: [] };
                    response.push(groupEntry);
                }

                const dayAssignment = {
                    date: dateStr,
                    facultyAssignments: []
                };

                const hostelBuckets = fCount === 4
                    ? [
                        { faculties: facultiesForDay.slice(0, 2), hostels: groupHostels.slice(0, 2) },
                        { faculties: facultiesForDay.slice(2, 4), hostels: groupHostels.slice(2) }
                    ]
                    : [{ faculties: facultiesForDay, hostels: groupHostels }];

                for (const bucket of hostelBuckets) {
                    for (const hostel of bucket.hostels) {

                        const assignedSoFar = hostel.nextRoom - 1;
                        const remainingRooms = hostel.numberOfRooms - assignedSoFar;
                        if (remainingRooms <= 0) continue;

                        const roomsToday = Math.ceil(remainingRooms / PLANNING_DAYS);

                        const startRoom = hostel.nextRoom;
                        const endRoom = Math.min(
                            hostel.nextRoom + roomsToday - 1,
                            hostel.numberOfRooms
                        );

                        hostel.nextRoom = endRoom + 1;

                        const totalRooms = endRoom - startRoom + 1;
                        const split = Math.ceil(totalRooms / bucket.faculties.length);

                        bucket.faculties.forEach((faculty, idx) => {
                            const fStart = startRoom + idx * split;
                            const fEnd = Math.min(fStart + split - 1, endRoom);
                            if (fStart > fEnd) return;

                            faculty.lastDuty = {
                                date: currentDate,
                                hostel: hostel.name,
                                roomRange: `${fStart}-${fEnd}`
                            };

                            dayAssignment.facultyAssignments.push({
                                facultyId: faculty._id,
                                hostel: hostel.name,
                                roomRange: `${fStart}-${fEnd}`,
                                employeeCode: faculty.employeeCode,
                                title: faculty.title,
                                facultyName: faculty.name,
                                designation: faculty.designation,
                                orgUnit: faculty.orgUnit,
                                employeeGroup: faculty.employeeGroup,
                                gender: faculty.gender,
                                personalEmail: faculty.personalEmail,
                                officialEmail: faculty.officialEmail,
                                mobile: faculty.mobile
                            });
                        });

                        bulkDutyOps.push({
                            insertOne: {
                                document: {
                                    date: currentDate,
                                    group: group.name,
                                    hostel: hostel.name,
                                    startRoom,
                                    endRoom,
                                    roomRange: `${startRoom}-${endRoom}`,
                                    faculty1: bucket.faculties[0] || null,
                                    faculty2: bucket.faculties[1] || null
                                }
                            }
                        });
                    }
                }

                // if (dayAssignment.facultyAssignments.length) {
                groupEntry.assignments.push(dayAssignment);
                // }
            }

            currentDate.setDate(currentDate.getDate() + 1);
        }

        if (bulkDutyOps.length) {
            await DutyAssignment.bulkWrite(bulkDutyOps, { session });
        }

        if (facultyUpdateMap.size) {
            const ops = [];
            for (const [id, update] of facultyUpdateMap.entries()) {
                ops.push({
                    updateOne: {
                        filter: { _id: id },
                        update: { $set: update }
                    }
                });
            }
            await Faculty.bulkWrite(ops, { session });
        }

        await session.commitTransaction();
        session.endSession();

        return res.status(200).json(response);

    } catch (err) {
        await session.abortTransaction();
        session.endSession();
        console.error(err);
        return res.status(500).json({ error: err.message });
    }
};

module.exports = { assignDuties };
