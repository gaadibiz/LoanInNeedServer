const prisma = require('../utils/prismaClient');

const AadhaarModel = {
  /**
   * Find Aadhaar verification record by userId
   */
  async findByUserId(userId, tx = prisma) {
    const client = tx;
    return client.aadhaarVerification.findUnique({
      where: { userId },
      select: {
        aadhaarNumber: true,
        userId: true,
        verified: true,
      }
    });
  },

  /**
   * Find Aadhaar verification record by Aadhaar Number
   */
  async findByAadhaarNumber(aadhaarNumber, tx = prisma) {
    const client = tx;
    return client.aadhaarVerification.findUnique({
      where: { aadhaarNumber },
      select: {
        aadhaarNumber: true,
        userId: true,
        verified: true,
      }
    });
  },

  /**
   * Find Aadhaar verification record by ID
   */
  async findById(id, tx = prisma) {
    const client = tx;
    return client.aadhaarVerification.findUnique({
      where: { id },
    });
  },

  /**
   * Create new Aadhaar verification record
   */
  async createAadhaarRecord(userId, aadhaarNumber, tx = prisma) {
    const client = tx;
    return client.aadhaarVerification.create({
      data: {
        userId,
        aadhaarNumber,
        verified: false,
      },
    });
  },

  /**
   * Update Aadhaar verification record
   */
  async updateAadhaarRecord(userId, data, tx = prisma) {
    const client = tx;
    return client.aadhaarVerification.update({
      where: { userId },
      data,
    });
  },

  /**
   * Verify Aadhaar (set verified = true and verifiedAt = now)
   */
  async verifyAadhaar(userId, tx = prisma) {
    const client = tx;
    return client.aadhaarVerification.update({
      where: { userId },
      data: {
        verified: true,
        verifiedAt: new Date(),
      },
    });
  },

  /**
   * Upsert the full e-Aadhaar payload fetched from Signzy's Get e-Aadhaar API
   * and mark the record as verified.
   */
  async saveEAadhaarDetails(userId, eAadhaar, tx = prisma) {
    const client = tx;
    const isRealAadhaar = (val) => val && /^[2-9]\d{11}$/.test(String(val).replace(/\s/g, ''));

    const existing = await client.aadhaarVerification.findUnique({
      where: { userId: Number(userId) },
    });

    const finalAadhaarNumber = (existing && isRealAadhaar(existing.aadhaarNumber))
      ? existing.aadhaarNumber
      : (isRealAadhaar(eAadhaar.uid) ? String(eAadhaar.uid).replace(/\s/g, '') : (eAadhaar.uid || `TEMP_${userId}`));

    const data = {
      // AadhaarVerification has no maskedAadharNumber column: writing it makes the whole save fail.
      aadhaarNumber: finalAadhaarNumber,
      verified: true,
      verifiedAt: new Date(),
      name: eAadhaar.name || null,
      dob: eAadhaar.dob || null,
      gender: eAadhaar.gender || null,
      address: eAadhaar.address || null,
      photoUrl: eAadhaar.photo || null,
      aadhaarJpegUrl: eAadhaar.aadhaarJpeg || null,
      splitAddress: eAadhaar.splitAddress || null,
      eAadhaarFetchedAt: new Date(),
    };
    return client.aadhaarVerification.upsert({
      where: { userId: Number(userId) },
      update: data,
      create: { userId: Number(userId), ...data },
    });
  },

  /**
   * Delete Aadhaar verification record
   */
  async deleteAadhaarRecord(userId, tx = prisma) {
    const client = tx;
    return client.aadhaarVerification.delete({
      where: { userId },
    });
  },
};

module.exports = AadhaarModel;
