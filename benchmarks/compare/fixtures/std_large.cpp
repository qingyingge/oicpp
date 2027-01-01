#include <iostream>

int main() {
    std::ios::sync_with_stdio(false);
    std::cin.tie(nullptr);

    long long value = 0;
    long long checksum = 0;
    while (std::cin >> value) {
        const long long transformed = (value * 31 + 7) % 1000003;
        checksum = (checksum + transformed) % 1000000007;
        std::cout << transformed << '\n';
    }
    std::cout << checksum << '\n';
    return 0;
}
