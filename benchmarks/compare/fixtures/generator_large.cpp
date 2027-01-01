#include <iostream>

int main() {
    std::ios::sync_with_stdio(false);
    std::cin.tie(nullptr);

    constexpr int count = 12000;
    unsigned value = 12345u;
    for (int i = 0; i < count; ++i) {
        value = value * 1103515245u + 12345u;
        std::cout << (value % 1000000u) << ((i % 16 == 15) ? '\n' : ' ');
    }
    return 0;
}
