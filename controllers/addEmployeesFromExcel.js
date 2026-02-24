const XLSX = require("xlsx");
const Faculty = require("../models/faculty");
const fs = require("fs");
const path = require("path");

const cleanHeader = (key) =>
    (key || "")
        .toString()
        .replace(/\./g, "")
        .replace(/\s+/g, "")
        .replace(/[^a-zA-Z0-9]/g, "")
        .toLowerCase();

const COLUMN_MAP = {
    employeecode: "employeeCode",
    empcode: "employeeCode",
    employeename: "name",
    name: "name",
    title: "title",
    designation: "designation",
    orgunit: "orgUnit",
    department: "orgUnit",
    employeegroup: "employeeGroup",
    type: "employeeGroup",
    gender: "gender",
    personalemailid: "personalEmail",
    personalemail: "personalEmail",
    emailid: "personalEmail",
    officialemailid: "officialEmail",
    officialemail: "officialEmail",
    mobile: "mobile",
    mobno: "mobile",
};

const parseRowToFaculty = (row) => {
    const get = (keys) => {
        for (const k of keys) {
            const v = row[k];
            if (v !== undefined && v !== null && String(v).trim() !== "") return v;
        }
        return "";
    };

    const empCode = get(["employeecode", "empcode", "EmployeeCode", "EmpCode"]);
    const name = get(["employeename", "name", "EmployeeName", "Name"]);

    if (!empCode || !name) return null;

    return {
        employeeCode: String(empCode).trim(),
        title: get(["title", "Title"]) || "",
        name: String(name).trim(),
        designation: get(["designation", "Designation"]) || "",
        orgUnit: get(["orgunit", "department", "OrgUnit", "Department"]) || "",
        employeeGroup: get(["employeegroup", "type", "EmployeeGroup", "Type"]) || "",
        gender: (get(["gender", "Gender"]) || "MALE").toString().trim(),
        personalEmail: get(["personalemailid", "personalemail", "emailid", "PersonalEmailid", "EmailID"]) || "",
        officialEmail: get(["officialemailid", "officialemail", "OFFICIALEmailid", "OfficialEmail"]) || "",
        mobile: get(["mobile", "mobno", "Mobile", "MobNo"]) ? String(get(["mobile", "mobno", "Mobile", "MobNo"])).trim() : "",
    };
};

const addEmployeesFromExcel = async (req, res) => {
    if (!req.file) return res.status(400).json({ message: "No file uploaded" });

    const filePath = req.file.path;
    const workbook = XLSX.readFile(filePath);
    const allData = [];
    const allStatus = [];

    for (const sheetName of workbook.SheetNames) {
        const worksheet = workbook.Sheets[sheetName];
        const rawData = XLSX.utils.sheet_to_json(worksheet, { header: 1 });

        if (!rawData.length) continue;

        const headers = rawData[0];
        const dataRows = rawData.slice(1);

        const cleanHeaders = headers.map((h) => cleanHeader(h));
        const rowToObj = (row) => {
            const obj = {};
            cleanHeaders.forEach((key, i) => {
                obj[key] = row[i];
            });
            return obj;
        };

        const mappedRows = dataRows.map((row) => {
            const obj = {};
            cleanHeaders.forEach((key, i) => {
                const modelKey = COLUMN_MAP[key] || key;
                obj[modelKey] = row[i];
            });
            obj._raw = rowToObj(row);
            return obj;
        });

        for (const row of mappedRows) {
            const faculty = parseRowToFaculty(row._raw || row);
            if (!faculty) {
                allStatus.push({
                    ...(row._raw || row),
                    sheet: sheetName,
                    status: "Skipped: Missing Employee Code or Name",
                });
                continue;
            }

            allData.push(faculty);
            allStatus.push({
                ...(row._raw || row),
                sheet: sheetName,
                status: "Processed (Inserted or Updated)",
            });
        }
    }

    const uniqueByCode = new Map();
    for (const f of allData) {
        uniqueByCode.set(f.employeeCode, f);
    }
    const uniqueFaculty = [...uniqueByCode.values()];

    const bulkOperations = uniqueFaculty.map((doc) => ({
        updateOne: {
            filter: { employeeCode: doc.employeeCode },
            update: {
                $set: doc,
                $setOnInsert: { lastDuty: {}, lastWeekEndDuty: {} },
            },
            upsert: true,
        },
    }));

    try {
        if (bulkOperations.length > 0) {
            await Faculty.bulkWrite(bulkOperations);
        }

        const newSheet = XLSX.utils.json_to_sheet(allStatus);
        const newWorkbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(newWorkbook, newSheet, "Status");

        const outputPath = path.join(__dirname, "../outputs", `processed_${Date.now()}.xlsx`);
        XLSX.writeFile(newWorkbook, outputPath);

        res.download(outputPath, (err) => {
            fs.unlink(filePath, () => {});
            fs.unlink(outputPath, () => {});
            if (err) console.error("Error sending file:", err);
        });
    } catch (err) {
        console.error(err);
        fs.unlink(filePath, () => {});
        res.status(500).json({ message: "Bulk operation failed", error: err.message });
    }
};

module.exports = {
    addEmployeesFromExcel,
};
